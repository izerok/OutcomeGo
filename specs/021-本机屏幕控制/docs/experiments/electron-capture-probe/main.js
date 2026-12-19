// Measures Electron desktopCapturer single-frame cost. Frames stay in memory; only sizes and timings are printed.
const { app, desktopCapturer, screen } = require("electron");
const now = () => Number(process.hrtime.bigint()) / 1e6;
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const mb = (n) => (n / 1048576).toFixed(0);
const metrics = () => app.getAppMetrics().reduce((s, m) => s + (m.memory.workingSetSize || 0), 0) / 1024; // KB -> MB

app.dock?.hide();
app.whenReady().then(async () => {
  const display = screen.getPrimaryDisplay();
  const scale = display.scaleFactor;
  const native = { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) };
  const aspect = display.size.height / display.size.width;
  console.log(`electron ${process.versions.electron}, display ${display.size.width}x${display.size.height} points, scale ${scale}, native ${native.width}x${native.height}`);
  console.log("thumbnail size      getSources ms (p50/max)   toJPEG q70 ms   JPEG KB   memory MB (all procs)");
  const sizes = [
    ["native (as screenbot)", native],
    ["1920 wide", { width: 1920, height: Math.round(1920 * aspect) }],
    ["1280 wide", { width: 1280, height: Math.round(1280 * aspect) }],
    ["960 wide", { width: 960, height: Math.round(960 * aspect) }],
  ];
  for (const [label, size] of sizes) {
    const capture = [], encode = [];
    let bytes = 0, shape = "";
    for (let i = 0; i < 12; i++) {
      const t0 = now();
      const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: size });
      const t1 = now();
      const image = sources.find((s) => s.display_id === String(display.id))?.thumbnail ?? sources[0]?.thumbnail;
      if (!image || image.isEmpty()) { console.log(`${label}: empty image (is Screen Recording granted?)`); break; }
      const jpeg = image.toJPEG(70);
      const t2 = now();
      if (i > 0) { capture.push(t1 - t0); encode.push(t2 - t1); }
      bytes = jpeg.length; shape = `${image.getSize().width}x${image.getSize().height}`;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!capture.length) continue;
    console.log(`${(label + " " + shape).padEnd(20)} ${median(capture).toFixed(0).padStart(6)} / ${Math.max(...capture).toFixed(0).padEnd(6)}        ${median(encode).toFixed(0).padStart(6)}        ${(bytes / 1024).toFixed(0).padStart(6)}      ${mb(metrics() * 1024 * 1024)}`.replace(/\s+$/, ""));
  }
  app.quit();
});
