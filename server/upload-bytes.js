// The files of an upload, for a browser whose add-on cannot open a path (Firefox): the bridge
// reads them when the add-on asks (GET_UPLOAD_CONTENTS in index.js). Contents never go into an
// error or a log.
import { promises as fs } from "node:fs";
import { basename, extname, isAbsolute } from "node:path";

export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;

// What a browser would report for the name; any other extension gives "", as in a browser.
const TYPES = {
  avif: "image/avif", bmp: "image/bmp", csv: "text/csv", css: "text/css",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  gif: "image/gif", gz: "application/gzip", htm: "text/html", html: "text/html", ics: "text/calendar",
  jpeg: "image/jpeg", jpg: "image/jpeg", js: "text/javascript", json: "application/json",
  m4a: "audio/mp4", md: "text/markdown", mjs: "text/javascript", mov: "video/quicktime",
  mp3: "audio/mpeg", mp4: "video/mp4", pdf: "application/pdf", png: "image/png",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  rtf: "application/rtf", svg: "image/svg+xml", tif: "image/tiff", tiff: "image/tiff",
  txt: "text/plain", wav: "audio/wav", webm: "video/webm", webp: "image/webp",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "text/xml", zip: "application/zip",
};

// Rounded up, so a total just over the limit does not read as the limit.
const megabytes = (bytes) => `${Math.ceil((bytes / 1024 / 1024) * 10) / 10} MB`;

function tooLarge(bytes) {
  return new Error(`the files are ${megabytes(bytes)} together; an upload to this browser takes at most ${megabytes(UPLOAD_MAX_BYTES)}`);
}

function unreadable(path, err) {
  if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return new Error(`there is no file at ${path}`);
  if (err?.code === "EACCES" || err?.code === "EPERM") return new Error(`no permission to read ${path}`);
  return new Error(`could not read ${path} (${err?.code || "unknown error"})`);
}

/** The paths of an upload_file call, as the extension reads them from the same params. */
export function uploadPaths(params) {
  if (Array.isArray(params?.files) && params.files.length) return params.files.map(String);
  return params?.filePath ? [String(params.filePath)] : [];
}

/**
 * [{ name, type, base64 }] for the paths, in order. Every path is checked before the first
 * byte is read. Throws an Error whose message is the reason, for `Upload failed: <reason>`.
 */
export async function readUploadFiles(paths) {
  let total = 0;
  for (const path of paths) {
    if (!isAbsolute(path)) throw new Error(`${path} is not an absolute path`);
    const info = await fs.stat(path).catch((err) => {
      throw unreadable(path, err);
    });
    if (info.isDirectory()) throw new Error(`${path} is a folder`);
    if (!info.isFile()) throw new Error(`${path} is not a regular file`); // reading a pipe may never end
    total += info.size;
  }
  if (total > UPLOAD_MAX_BYTES) throw tooLarge(total);

  const out = [];
  let read = 0;
  for (const path of paths) {
    const bytes = await fs.readFile(path).catch((err) => {
      throw unreadable(path, err);
    });
    read += bytes.length;
    if (read > UPLOAD_MAX_BYTES) throw tooLarge(read); // it grew since the check
    const type = TYPES[extname(path).slice(1).toLowerCase()] || "";
    out.push({ name: basename(path), type, base64: bytes.toString("base64") });
  }
  return out;
}
