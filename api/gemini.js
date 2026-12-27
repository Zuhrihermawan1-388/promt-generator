// Server: API key hanya ada di sini (Environment Variables), tidak pernah dikirim ke browser.
const TEXT_MODEL = process.env.TEXT_MODEL || "gemini-3.8-flash";
const IMAGE_MODEL = process.env.IMAGE_MODEL || "gemini-nano-banana-2.1";
const APPS = ["ChatGPT", "Gemini (Nano Banana)", "Midjourney", "Stable Diffusion / Flux", "Umum"];
const MODES = {
  mirip: "Recreate the reference image as faithfully as possible.",
  gaya: "Copy only the style, lighting, color grading and composition; leave the subject as a [SUBJECT] placeholder.",
  wajah: "The user will attach their own photo to the image tool. Write an edit prompt that keeps their face and identity unchanged and applies the reference's pose, setting, lighting and style."
};
const RULES = "Never guess or name the identity of any person. Never produce nude or sexual content, and never sexualize anyone who may be a minor. Do not create content that humiliates a real person. If asked for any of these, refuse briefly in Indonesian.";

module.exports = async (req, res) => {
  const fail = (code, error) => res.status(code).json({ error });
  if (req.method !== "POST") return fail(405, "Metode tidak didukung.");
  const { APP_PASSWORD } = process.env;
  const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  if (!GEMINI_API_KEY || !APP_PASSWORD) return fail(500, "Server belum diisi GEMINI_API_KEY dan APP_PASSWORD.");
  const b = req.body || {};
  if (b.password !== APP_PASSWORD) return fail(401, "Password salah.");
  if (b.action !== "tool" && !b.reference) return fail(400, "Upload foto referensi dulu.");
  const pic = data => ({ type: "image", mime_type: "image/jpeg", data: String(data) });
  const ref = b.reference ? pic(b.reference) : null;
  const cut = (v, n) => String(v || "").slice(0, n);

  // kalau model sedang penuh, coba lagi lalu pindah ke model cadangan
  async function ask(model, input, extra) {
    const list = model === IMAGE_MODEL ? [model, model, "gemini-3.1-flash-image"] : [model, "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"];
    let last;
    for (let i = 0; i < list.length; i++) {
      try { return await once(list[i], input, extra); }
      catch (e) {
        last = e;
        if (![404, 429, 500, 503, 529].includes(e.status) && !/high demand|overloaded/i.test(e.message)) throw e;
        if (i < list.length - 1) await new Promise(r => setTimeout(r, 1500));
      }
    }
    throw Object.assign(new Error("Server Gemini lagi penuh atau kuotamu habis. Coba lagi beberapa menit lagi."), { status: last.status || 503 });
  }
  async function once(model, input, extra) {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY, "Api-Revision": "2026-05-20" },
      body: JSON.stringify({ model, input, store: false, ...extra })
    });
    const raw = await r.text();
    let d; try { d = JSON.parse(raw); } catch { d = {}; }
    if (!r.ok) throw Object.assign(new Error("Gemini " + r.status + " (" + model + "): " + (d.error?.message || d[0]?.error?.message || raw.slice(0, 300))), { status: r.status });
    return (d.steps || []).filter(s => s.type === "model_output").flatMap(s => s.content || []);
  }
  const words = out => out.filter(c => c.type === "text").map(c => c.text).join("").trim();
  const say = text => ({ type: "text", text });

  try {
    if (b.action === "tool") {
      const TOOLS = {
        text: "Turn this short description into one complete, detailed image prompt.",
        rewrite: "Rewrite this image prompt so it is clearer and better structured, keeping its meaning.",
        merge: "Merge the two image prompts into one coherent prompt without contradictions.",
        translate: "Translate this image prompt, keeping every detail and any parameters.",
        short: "Shorten this image prompt to under 60 words, keeping the essential details.",
        extend: "Extend this image prompt with richer detail on lighting, camera, composition and texture.",
        concept: "Invent 5 distinct photo concepts, each with a short title and a ready-to-use image prompt. Write titles in Indonesian and prompts in English.",
        batch: "Write distinct alternative versions of this image prompt, numbered."
      };
      if (!Object.hasOwn(TOOLS, b.tool)) return fail(400, "Alat tidak dikenal.");
      const lang = ["English", "Indonesia", "Jawa", "Sunda", "Japanese", "Korean", "Chinese"].includes(b.lang) ? b.lang : "English";
      const num = ["3", "5", "8"].includes(b.num) ? b.num : "3";
      let text = TOOLS[b.tool] + (b.tool === "batch" ? " Write exactly " + num + "." : "") + (b.tool === "translate" ? " Target language: " + lang + "." : b.tool === "concept" ? "" : " Write the result in English.") +
        " Reply with only the result, plain text.\n" + RULES + "\n\nInput:\n" + (cut(b.a, 6000) || "free theme");
      if (b.tool === "merge") text += "\n\nSecond prompt:\n" + cut(b.b, 6000);
      const result = words(await ask(TEXT_MODEL, [say(text)]));
      return result ? res.status(200).json({ text: result }) : fail(422, "Tidak ada hasil.");
    }
    if (b.action === "detect") {
      const t = words(await ask(TEXT_MODEL, [say('Count the people in this photo, left to right, at most 5. Reply with only a JSON array of short Indonesian position and outfit labels, e.g. ["kiri, jaket hitam"]. Never identify anyone.'), ref]));
      const people = JSON.parse(t.slice(t.indexOf("["), t.lastIndexOf("]") + 1));
      return res.status(200).json({ people });
    }
    if (b.action === "image") {
      const faces = (Array.isArray(b.faces) ? b.faces : []).slice(0, 5);
      // cek dulu semua foto sebelum membuat gambar
      const check = words(await ask(TEXT_MODEL, [say("Check all photos. Reply with only NO if any photo has nudity or sexual content, or if the request below asks for sexual, revealing or humiliating results. Otherwise reply only YES.\nRequest: " + cut(b.prompt, 8000) + " " + cut(b.extra, 1000)), ref, ...faces.map(f => pic(f.data))]));
      if (!/^yes/i.test(check)) return fail(422, "Foto atau permintaan ini tidak bisa diproses.");
      let text = "Photo 1 is the reference. Recreate it as exactly as possible: same framing, crop, camera angle, position and size of each person, head tilt, expression, hand poses, outfits and their color shades, background objects, stickers, text, lighting, color grade and grain. Where the description and Photo 1 differ, follow Photo 1.\n";
      faces.forEach((f, i) => { text += "Photo " + (i + 2) + " supplies the face and identity for the person at position " + Number(f.n) + " (" + cut(f.label, 100) + ") counting left to right. Keep that face accurate.\n"; });
      text += RULES + "\nDescription:\n" + cut(b.prompt, 8000) + "\nExtra: " + cut(b.extra, 1000);
      const ratio = ["1:1", "3:4", "4:3", "9:16", "16:9"].includes(b.ratio) ? b.ratio : null;
      const out = await ask(IMAGE_MODEL, [say(text), ref, ...faces.map(f => pic(f.data))], ratio ? { response_format: { type: "image", aspect_ratio: ratio } } : {});
      const img = out.filter(c => c.type === "image").pop();
      return img ? res.status(200).json({ image: img.data, mime: img.mime_type || "image/png" }) : fail(422, "Gambar tidak dibuat. Coba ubah fotonya.");
    }
    const app = APPS.includes(b.app) ? b.app : "Umum";
    const level = { ringkas: "concise, under 80 words", detail: "detailed", super: "exhaustive" }[b.level] || "exhaustive";
    let text = "You are an expert image-prompt writer. Write one accurate prompt for " + app + " from the reference photo.\nGoal: " + (MODES[b.mode] || MODES.mirip) +
      "\nDetail level: " + level + ". If it is a collage, state the layout and describe every frame. Look closely and be precise. Cover in order: aspect ratio and layout; each person's position and size in the frame as percentages, head tilt, gaze direction, expression, mouth, both hands and fingers, body angle; hair color, length, parting and strands; makeup; every clothing item with exact color shade, material, fit, folds and pattern; accessories; each background object and where it is; stickers and text with exact wording and position; camera distance, angle, focal length, depth of field; light direction and softness; color grade, grain, image quality. Describe only what is there.\n" + RULES +
      "\nWrite in English. Reply with only the prompt.\nExtra wishes (may be Indonesian): " + (cut(b.note, 1000) || "none");
    if (b.previous && b.fix) text += "\n\nPrevious prompt:\n" + cut(b.previous, 8000) + "\n\nRevise it: " + cut(b.fix, 1000);
    const result = words(await ask(TEXT_MODEL, [say(text), ref]));
    return result ? res.status(200).json({ text: result }) : fail(422, "Tidak ada hasil. Coba foto lain.");
  } catch (e) {
    return fail(e.status || 502, e.status ? e.message : "Gagal memproses. Coba lagi.");
  }
};
module.exports.config = { maxDuration: 60 };
