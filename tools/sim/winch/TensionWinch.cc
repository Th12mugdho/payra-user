/*
 * Payra winch for Gazebo Harmonic (gz-sim 8): a replacement for the team's libFusionHexaWinch.so
 * (fusion_hexa::TensionWinch), whose source is not in the simulation package. It reads the same <plugin>
 * block the package's model.full.sdf already carries, so the model loads it unchanged.
 *
 * The rope is a tension-only spring-damper between the winch anchor on the drone (<anchor>, in <base_link>)
 * and the knot on the box (<payload_attach>, in <payload_link>). When the distance between them is longer
 * than the rope paid out, the rope pulls both ends towards each other with
 *     T = stiffness * stretch + damping * stretch_rate,   0 <= T <= max_tension;
 * when it is shorter the rope is slack and pulls nothing. The box hangs, swings, rests on the ground and
 * loads the drone like the real one.
 *
 * The winch pays out (+) or reels in (-) at the commanded speed, at most <max_payout_speed>, keeping the
 * rope between <min_length> and <max_length>. A command lasts <command_timeout> seconds of simulated
 * time: when commands stop, the drum stops (hold-to-run, as the team's controller and the Payra bridge
 * send them).
 *
 * Topics (<model> is the model's name, payra_0 in the team's set-up):
 *   /model/<model>/winch/cmd_vel      gz.msgs.Double  in   m/s, + lowers
 *   /model/<model>/winch/rope_length  gz.msgs.Double  out  m (the team's winch_controller.py reads it)
 *   /model/<model>/winch/tension      gz.msgs.Double  out  N
 *
 * <drum_center>, <drum_half_width>, <drum_radius> and <rope_diameter> are read but not modelled: the rope
 * leaves from <anchor>.
 */
#include <algorithm>
#include <atomic>
#include <chrono>
#include <memory>
#include <mutex>
#include <optional>
#include <string>

#include <gz/math/Pose3.hh>
#include <gz/math/Vector3.hh>
#include <gz/msgs/double.pb.h>
#include <gz/plugin/Register.hh>
#include <gz/sim/Link.hh>
#include <gz/sim/Model.hh>
#include <gz/sim/System.hh>
#include <gz/sim/Util.hh>
#include <gz/sim/components/Inertial.hh>
#include <gz/transport/Node.hh>
#include <sdf/Element.hh>

namespace fusion_hexa
{
using gz::math::Vector3d;

class TensionWinch : public gz::sim::System, public gz::sim::ISystemConfigure, public gz::sim::ISystemPreUpdate
{
public:
  void Configure(const gz::sim::Entity &_entity, const std::shared_ptr<const sdf::Element> &_sdf,
                 gz::sim::EntityComponentManager &_ecm, gz::sim::EventManager &) override
  {
    gz::sim::Model model(_entity);
    if (!model.Valid(_ecm)) { gzerr << "TensionWinch: must be attached to a model\n"; return; }
    const std::string name = model.Name(_ecm);

    auto text = [&](const char *key, const std::string &def) {
      return _sdf->HasElement(key) ? _sdf->Get<std::string>(key) : def; };
    auto num = [&](const char *key, double def) { return _sdf->HasElement(key) ? _sdf->Get<double>(key) : def; };
    auto vec = [&](const char *key, const Vector3d &def) { return _sdf->HasElement(key) ? _sdf->Get<Vector3d>(key) : def; };

    const std::string baseName = text("base_link", "base_link"), payloadName = text("payload_link", "delivery_payload");
    this->anchor = vec("anchor", Vector3d(0, 0, -0.105));
    this->attach = vec("payload_attach", Vector3d::Zero);
    this->minLength = num("min_length", 0.075);
    this->maxLength = num("max_length", 10.0);
    this->length = std::clamp(num("initial_length", 0.165), this->minLength, this->maxLength);
    this->maxSpeed = num("max_payout_speed", 0.15);
    this->stiffness = num("stiffness", 400.0);
    this->damping = num("damping", 18.0);
    this->maxTension = num("max_tension", 45.0);
    this->timeout = num("command_timeout", 0.75);

    this->base = gz::sim::Link(model.LinkByName(_ecm, baseName));
    this->payload = gz::sim::Link(model.LinkByName(_ecm, payloadName));
    if (!this->base.Valid(_ecm) || !this->payload.Valid(_ecm)) {
      gzerr << "TensionWinch: links '" << baseName << "' and '" << payloadName << "' not both found in " << name << "\n";
      return;
    }
    this->base.EnableVelocityChecks(_ecm);
    this->payload.EnableVelocityChecks(_ecm);

    const std::string prefix = "/model/" + name + "/winch/";
    const std::string cmdTopic = text("command_topic", prefix + "cmd_vel");
    this->node.Subscribe(cmdTopic, &TensionWinch::OnCommand, this);
    this->lengthPub = this->node.Advertise<gz::msgs::Double>(text("length_topic", prefix + "rope_length"));
    this->tensionPub = this->node.Advertise<gz::msgs::Double>(text("tension_topic", prefix + "tension"));
    this->ready = true;
    gzmsg << "TensionWinch: " << baseName << " -> " << payloadName << ", rope " << this->length << " m (" << this->minLength
          << " .. " << this->maxLength << " m), commands on " << cmdTopic << "\n";
  }

  void PreUpdate(const gz::sim::UpdateInfo &_info, gz::sim::EntityComponentManager &_ecm) override
  {
    if (!this->ready) return;
    const double now = std::chrono::duration<double>(_info.simTime).count();
    const double dt = std::chrono::duration<double>(_info.dt).count();

    // the drum: integrate the commanded speed while commands keep coming
    const unsigned seen = this->commands.load();
    if (seen != this->commandsSeen) { this->commandsSeen = seen; this->lastCommand = now; }
    if (!_info.paused && dt > 0) {
      double speed = 0.0;
      if (now - this->lastCommand <= this->timeout) {
        std::lock_guard<std::mutex> lock(this->mutex);
        speed = std::clamp(this->command, -this->maxSpeed, this->maxSpeed);
      }
      this->length = std::clamp(this->length + speed * dt, this->minLength, this->maxLength);
    }

    // the rope: where both ends are and how fast they part
    const auto basePose = gz::sim::worldPose(this->base.Entity(), _ecm);
    const auto payloadPose = gz::sim::worldPose(this->payload.Entity(), _ecm);
    const Vector3d top = basePose.Pos() + basePose.Rot().RotateVector(this->anchor);
    const Vector3d knot = payloadPose.Pos() + payloadPose.Rot().RotateVector(this->attach);
    Vector3d d = knot - top;
    const double dist = d.Length();
    double tension = 0.0;
    if (!_info.paused && dist > this->length && dist > 1e-6) {
      const Vector3d u = d / dist;                         // from the drone down to the box
      const Vector3d vTop = this->base.WorldLinearVelocity(_ecm, this->anchor).value_or(Vector3d::Zero);
      const Vector3d vKnot = this->payload.WorldLinearVelocity(_ecm, this->attach).value_or(Vector3d::Zero);
      const double rate = (vKnot - vTop).Dot(u);           // + while the ends move apart
      tension = std::clamp(this->stiffness * (dist - this->length) + this->damping * rate, 0.0, this->maxTension);
      // forces at the two ends; AddWorldForce takes the point relative to each link's centre of mass
      this->payload.AddWorldForce(_ecm, -tension * u, this->attach - this->Com(this->payload, _ecm));
      this->base.AddWorldForce(_ecm, tension * u, this->anchor - this->Com(this->base, _ecm));
    }

    if (now - this->lastPublish >= 0.05 || now < this->lastPublish) {     // 20 Hz of simulated time
      this->lastPublish = now;
      gz::msgs::Double msg;
      msg.set_data(this->length);
      this->lengthPub.Publish(msg);
      msg.set_data(tension);
      this->tensionPub.Publish(msg);
    }
  }

private:
  void OnCommand(const gz::msgs::Double &_msg)
  {
    {
      std::lock_guard<std::mutex> lock(this->mutex);
      this->command = _msg.data();
    }
    this->commands++;
  }

  Vector3d Com(const gz::sim::Link &_link, const gz::sim::EntityComponentManager &_ecm) const
  {
    const auto *inertial = _ecm.Component<gz::sim::components::Inertial>(_link.Entity());
    return inertial ? inertial->Data().Pose().Pos() : Vector3d::Zero;
  }

  bool ready = false;
  gz::sim::Link base, payload;
  Vector3d anchor, attach;
  double length = 0.165, minLength = 0.075, maxLength = 10.0, maxSpeed = 0.15;
  double stiffness = 400.0, damping = 18.0, maxTension = 45.0, timeout = 0.75;
  double lastCommand = -1e9, lastPublish = -1e9;
  unsigned commandsSeen = 0;

  std::mutex mutex;
  double command = 0.0;
  std::atomic<unsigned> commands{0};

  gz::transport::Node node;
  gz::transport::Node::Publisher lengthPub, tensionPub;
};
}  // namespace fusion_hexa

GZ_ADD_PLUGIN(fusion_hexa::TensionWinch, gz::sim::System, fusion_hexa::TensionWinch::ISystemConfigure,
              fusion_hexa::TensionWinch::ISystemPreUpdate)
