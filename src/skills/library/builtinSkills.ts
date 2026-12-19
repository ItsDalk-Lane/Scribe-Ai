import { Buffer } from "node:buffer";
import { gunzipSync } from "node:zlib";
import builtinSkillAssets from "./builtinSkillAssets";
import type { SkillPackage } from "./contracts";


export const BUILTIN_SKILL_PROVENANCE = Object.freeze(
  builtinSkillAssets.map(({ name, repository, revision, upstreamPath, license, adaptedFiles }) =>
    Object.freeze({
      name,
      repository,
      revision,
      upstreamPath,
      license,
      adaptedFiles: Object.freeze([...adaptedFiles]),
      sourceUrl: `${repository}/tree/${revision}/${upstreamPath}`,
    })
  )
);

export function getBuiltinSkillPackages(): SkillPackage[] {
  const encoder = new TextEncoder();
  return builtinSkillAssets.map((asset) => ({
    name: asset.name,
    source: {
      kind: "builtin",
      origin: `${asset.repository}/tree/main/${asset.upstreamPath}`,
      // The upstream revision stays pinned when only Scribe’s compatibility notes change.
      version: asset.adaptedFiles.length ? `${asset.revision}+scribe.en.1` : asset.revision,
    },
    files: asset.files.map((file) => ({
      path: file.path,
      data: "gzipBase64" in file && typeof file.gzipBase64 === "string"
        ? new Uint8Array(gunzipSync(Buffer.from(file.gzipBase64, "base64")))
        : encoder.encode(file.content),
    })),
  }));
}
