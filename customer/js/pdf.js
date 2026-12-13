/* Payra customer site: the printable landing marker.
   Writes a one-page vector PDF by hand (no library): the marker is a few rectangles, so it prints
   sharp at any size and at an exact physical width. The black square is 20 x 20 inches (508 mm),
   the size the drone's detector is calibrated for; that is a print-shop job, not a home printer one. */
(function () {
  "use strict";
  var P = window.Payra;
  var MM = 72 / 25.4;                                    // PDF points per millimetre

  function inches(mm) { return String(Math.round(mm / 25.4 * 10) / 10); }

  /* Two sheets, same marker. "border" adds white around the square so the detector can find its edge
     on any floor; "exact" is the square alone, edge to edge, and needs a light surface under it. */
  function sheets() {
    var m = P.config.marker, side = inches(m.sideMm), outer = m.sideMm + 2 * m.borderMm;
    return {
      border: { page: outer, marker: m.sideMm, tag: side + "in-on-" + inches(outer) + "in-sheet",
                label: inches(outer) + " × " + inches(outer) + " in sheet, white border (recommended)" },
      exact:  { page: m.sideMm, marker: m.sideMm, tag: side + "in",
                label: side + " × " + side + " in sheet, marker edge to edge" }
    };
  }

  function n(v) { return String(Math.round(v * 1000) / 1000); }

  /* The built-in PDF fonts only cover Latin letters; anything else becomes "?". */
  function latin(s) { return String(s).replace(/[^\x20-\x7E\xA0-\xFF]/g, "?"); }
  function lit(s) { return "(" + latin(s).replace(/([\\()])/g, "\\$1") + ")"; }

  function assemble(wPt, hPt, content, title) {
    var objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + n(wPt) + " " + n(hPt) + "]" +
        " /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
      "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
      "<< /Title " + lit(title) + " /Creator (Payra customer site) /Producer (Payra) >>"
    ];
    var out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", offsets = [];
    objs.forEach(function (body, i) {
      offsets.push(out.length);
      out += (i + 1) + " 0 obj\n" + body + "\nendobj\n";
    });
    var xref = out.length;
    out += "xref\n0 " + (objs.length + 1) + "\n0000000000 65535 f \n";
    offsets.forEach(function (o) { out += ("0000000000" + o).slice(-10) + " 00000 n \n"; });
    out += "trailer\n<< /Size " + (objs.length + 1) + " /Root 1 0 R /Info 6 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";

    var bytes = new Uint8Array(out.length);              // every character above is one byte (Latin-1)
    for (var i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xFF;
    return bytes;
  }

  /* opts: { id, username, sheet: "border" | "exact" }  ->  { bytes, blob, filename, markerMm, pageMm } */
  function markerSheet(opts) {
    var all = sheets(), key = all[opts.sheet] ? opts.sheet : "border", s = all[key];
    var W = s.page * MM, S = s.marker * MM, cell = S / P.aruco.size, x0 = (W - S) / 2, ops = [];

    /* one black square, then the white cells as a single filled path (no seams between them) */
    ops.push("0 0 0 rg " + n(x0) + " " + n(x0) + " " + n(S) + " " + n(S) + " re f");
    ops.push("1 1 1 rg");
    P.aruco.whiteRuns(opts.id).forEach(function (u) {
      ops.push(n(x0 + u.col * cell) + " " + n(x0 + S - (u.row + 1) * cell) + " " + n(u.len * cell) + " " + n(cell) + " re");
    });
    ops.push("f");

    /* one line in the bottom border saying what this is and how to print it */
    if (x0 > 60) {
      ops.push("BT /F1 14 Tf 0.4 0.4 0.4 rg " + n(x0) + " " + n(x0 * 0.36) + " Td " + lit(
        "PAYRA landing marker   |   ID " + opts.id + "   |   OpenCV " + P.aruco.dict +
        "   |   black square " + s.marker + " mm (" + inches(s.marker) + " in)   |   print at 100% on matt material   |   account: " + opts.username
      ) + " Tj ET");
    }

    var bytes = assemble(W, W, ops.join("\n"), "Payra landing marker " + opts.id);
    return {
      bytes: bytes,
      blob: new Blob([bytes], { type: "application/pdf" }),
      filename: "payra-marker-id" + opts.id + "-" + s.tag + ".pdf",
      markerMm: s.marker, pageMm: s.page, sheet: key
    };
  }

  function download(blob, filename) {
    var url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  P.pdf = { sheets: sheets, markerSheet: markerSheet, download: download, inches: inches };
})();
