export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end("Method Not Allowed");
  }

  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += part.length;
    if (bytes > 32768) return res.status(413).end("Log batch too large");
    chunks.push(part);
  }

  const body = Buffer.concat(chunks).toString("utf8").trim();
  if (body) {
    const session = String(req.headers["x-cronus-session"] || "unknown")
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 48);
    console.log("[cronus:" + session + "]\n" + body);
  }

  return res.status(204).end();
}
