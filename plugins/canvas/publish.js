// canvas/publish.js — install a rendered PNG (or any image the user asked to
// share) into the configured publish directory. Names are timestamped and
// never overwrite an existing file: _1, _2, ... suffixes are tried instead, so
// concurrent sessions and repeated shows cannot clobber each other.

import { constants } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { extname, join } from "node:path";

const MAX_SUFFIX = 1000;

export function safeStem(value, fallback = "canvas") {
  const stem = String(value ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|-+$/g, "")
    .slice(0, 80);
  return stem || fallback;
}

export function publishName(stem, stampValue, extension = ".png", suffix = 0) {
  const base = `${String(stampValue).replace(/[: ]/g, "_")}-${safeStem(stem)}`;
  return `${base}${suffix ? `_${suffix}` : ""}${extension}`;
}

// copyFile with COPYFILE_EXCL is the reservation: if the name already exists,
// the call fails with EEXIST and the next suffix is tried.
export async function installFile(source, dir, stem, stampValue) {
  await mkdir(dir, { recursive: true });
  const extension = (extname(source) || ".png").toLowerCase();
  for (let suffix = 0; suffix < MAX_SUFFIX; suffix += 1) {
    const target = join(dir, publishName(stem, stampValue, extension, suffix));
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL);
      return target;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  throw new Error(`could not find a free name in ${dir}`);
}
