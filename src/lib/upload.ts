// Saves an uploaded form file under public/uploads/<subdir> (served by /uploads/[...path]).
// Returns the public URL and the original file name, or empty strings when no file was sent.
export async function saveUpload(file: unknown, subdir: string): Promise<{ fileUrl: string; fileName: string }> {
  if (!file || typeof file === "string") return { fileUrl: "", fileName: "" };
  const f = file as File;
  if (!f.size || !f.arrayBuffer) return { fileUrl: "", fileName: "" };
  const { writeFile, mkdir } = await import("node:fs/promises");
  const path = await import("node:path");
  const buf = Buffer.from(await f.arrayBuffer());
  const safe = (f.name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-60);
  const fname = `${Date.now()}-${safe}`;
  const dir = path.join(process.cwd(), "public", "uploads", subdir);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, fname), buf);
  return { fileUrl: `/uploads/${subdir}/${fname}`, fileName: (f.name || "file").slice(0, 120) };
}
