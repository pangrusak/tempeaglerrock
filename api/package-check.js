export default async function handler(req, res) {
  const origin = "https://tempeaglerrock.vercel.app";
  const checks = {};
  for (const path of ["/cronus.pak", "/cronus-extra.pak"]) {
    try {
      const response = await fetch(new URL(path, origin), {
        headers: { Range: "bytes=0-31", "Cache-Control": "no-cache" }
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      checks[path] = {
        status: response.status,
        contentRange: response.headers.get("content-range"),
        contentLength: response.headers.get("content-length"),
        bodyBytes: bytes.length,
        prefix: new TextDecoder().decode(bytes.slice(0, 16)),
        hex: [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""),
        isLfsPointer: new TextDecoder().decode(bytes).startsWith("version https://git-lfs.github.com/spec/v1")
      };
    } catch (error) {
      checks[path] = { error: String(error) };
    }
  }
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({ host: req.headers.host, checks });
}
