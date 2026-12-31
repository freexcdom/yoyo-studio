import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AGENT_SKILL_MAX_IMPORT_BYTES, type AgentSkillError } from "@t3tools/contracts";

import {
  extractSkillFilesFromZipBuffer,
  fetchGitHubSkillPackage,
  normalizePastedSkillMarkdown,
  normalizeSkillSlug,
  parseGitHubSkillUrl,
  prepareSkillImportFromBase64Files,
  prepareSkillImportFromRawFiles,
  validateImportRelativePath,
} from "./skillImportSupport.ts";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface TestZipEntry {
  readonly name: string;
  readonly content: string | Uint8Array;
  readonly flags?: number;
  readonly externalAttributes?: number;
}

/** Builds a minimal uncompressed (STORE) ZIP buffer with full control over header bits for security tests. */
function buildTestZip(entries: ReadonlyArray<TestZipEntry>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const dataBytes =
      typeof entry.content === "string"
        ? Buffer.from(entry.content, "utf8")
        : Buffer.from(entry.content);
    const checksum = crc32(dataBytes);
    const flags = entry.flags ?? 0;
    const extAttrs = entry.externalAttributes ?? 0o100644 << 16;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(0, 8); // compression method: STORE
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(dataBytes.length, 18);
    localHeader.writeUInt32LE(dataBytes.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBytes, dataBytes);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir header signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3)
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(0, 10); // compression method: STORE
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(dataBytes.length, 20);
    centralHeader.writeUInt32LE(dataBytes.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(extAttrs >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + dataBytes.length;
  }

  const centralDirSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

describe("skillImportSupport", () => {
  it("normalizes slugs and rejects unsafe relative paths including traversal, NUL, drive letters, and Windows reserved names", () => {
    expect(normalizeSkillSlug("  My Cool Skill! ")).toBe("my-cool-skill");
    expect(normalizeSkillSlug("!!!")).toBeNull();

    expect(validateImportRelativePath("SKILL.md")).toBe("SKILL.md");
    expect(validateImportRelativePath("scripts\\run.py")).toBe("scripts/run.py");
    expect(validateImportRelativePath(".DS_Store")).toBeNull();
    expect(validateImportRelativePath("__MACOSX/SKILL.md")).toBeNull();
    expect(validateImportRelativePath(".git/config")).toBeNull();

    for (const unsafe of [
      "../escape.txt",
      "scripts/../../etc/passwd",
      "/etc/passwd",
      "C:\\Windows\\system32\\cmd.exe",
      "bad\u0000name.md",
      "trailing-dot./SKILL.md",
      "trailing-space /SKILL.md",
      "ads:stream.txt",
      "CON.txt",
      "scripts/NUL",
      "COM1.md",
      "LPT9.json",
    ]) {
      expect(() => validateImportRelativePath(unsafe)).toThrow();
    }
  });

  it("normalizes pasted Markdown with or without YAML frontmatter", () => {
    const withHeader = normalizePastedSkillMarkdown(
      "---\nname: code-audit\ndescription: Audit PR diffs.\n---\n# Code Audit\n",
    );
    expect(withHeader.slug).toBe("code-audit");
    expect(withHeader.files).toHaveLength(1);
    expect(withHeader.files[0]?.relativePath).toBe("SKILL.md");

    const plain = normalizePastedSkillMarkdown(
      "# Release Notes Helper\n\nSummarize merged commits into clean release notes.\n",
    );
    expect(plain.slug).toBe("release-notes-helper");
    expect(plain.skillMdContent).toContain('name: "release-notes-helper"');
    expect(plain.skillMdContent).toContain("Summarize merged commits");
  });

  it("prepares multi-file imports from folders/base64, unwraps top folder, and rejects ambiguous multi-skill trees", () => {
    const pkg = prepareSkillImportFromBase64Files([
      {
        relativePath: "my-skill/SKILL.md",
        contentBase64: Buffer.from("---\nname: my-skill\n---\n# My Skill\n").toString("base64"),
      },
      {
        relativePath: "my-skill/references/guide.md",
        contentBase64: Buffer.from("# Guide\n").toString("base64"),
      },
      {
        relativePath: "my-skill/.DS_Store",
        contentBase64: Buffer.from("junk").toString("base64"),
      },
    ]);
    expect(pkg.slug).toBe("my-skill");
    expect(pkg.files.map((f) => f.relativePath).sort()).toEqual([
      "SKILL.md",
      "references/guide.md",
    ]);

    expect(() =>
      prepareSkillImportFromRawFiles([
        { relativePath: "a/SKILL.md", bytes: Buffer.from("# A") },
        { relativePath: "b/SKILL.md", bytes: Buffer.from("# B") },
      ]),
    ).toThrow(/Multiple SKILL\.md/);
  });

  it.effect(
    "extracts valid ZIP packages and blocks Zip-Slip, symlinks, encrypted archives, and oversized payloads",
    () =>
      Effect.gen(function* () {
        const validZip = buildTestZip([
          {
            name: "demo-skill/SKILL.md",
            content: "---\nname: demo-skill\ndescription: Demo.\n---\n# Demo\n",
          },
          {
            name: "demo-skill/scripts/helper.ts",
            content: "export const ok = true;\n",
          },
        ]);
        const extracted = yield* extractSkillFilesFromZipBuffer(validZip);
        expect(extracted.slug).toBe("demo-skill");
        expect(extracted.files.map((f) => f.relativePath).sort()).toEqual([
          "SKILL.md",
          "scripts/helper.ts",
        ]);

        // Zip-Slip path traversal
        const zipSlip = buildTestZip([
          { name: "../outside.txt", content: "evil" },
          { name: "SKILL.md", content: "# ok" },
        ]);
        const slipErr = (yield* Effect.flip(
          extractSkillFilesFromZipBuffer(zipSlip),
        )) as AgentSkillError;
        expect(["path_escape", "invalid_import"]).toContain(slipErr.code);

        // Unix symlink inside ZIP (S_IFLNK = 0o120000)
        const symlinkZip = buildTestZip([
          { name: "demo/SKILL.md", content: "# Demo" },
          {
            name: "demo/link",
            content: "/etc/passwd",
            externalAttributes: 0o120777 << 16,
          },
        ]);
        const symlinkErr = (yield* Effect.flip(
          extractSkillFilesFromZipBuffer(symlinkZip),
        )) as AgentSkillError;
        expect(symlinkErr.code).toBe("path_escape");

        // Encrypted entry inside ZIP
        const encryptedZip = buildTestZip([
          { name: "demo/SKILL.md", content: "# Secret", flags: 0x0001 },
        ]);
        const encryptedErr = (yield* Effect.flip(
          extractSkillFilesFromZipBuffer(encryptedZip),
        )) as AgentSkillError;
        expect(encryptedErr.code).toBe("invalid_import");

        // Oversized total payload (> 10 MB)
        const oversizedZip = buildTestZip([
          { name: "demo/SKILL.md", content: "# Big" },
          { name: "demo/blob.bin", content: new Uint8Array(AGENT_SKILL_MAX_IMPORT_BYTES + 1024) },
        ]);
        const bigErr = (yield* Effect.flip(
          extractSkillFilesFromZipBuffer(oversizedZip),
        )) as AgentSkillError;
        expect(bigErr.code).toBe("too_large");
      }),
  );

  it("parses GitHub URLs strictly and blocks non-HTTPS, non-GitHub hosts, credentials, and custom ports", () => {
    expect(
      parseGitHubSkillUrl("https://github.com/acme/skills/tree/main/skills/code-review"),
    ).toMatchObject({
      kind: "repo-zip",
      owner: "acme",
      repo: "skills",
      ref: "main",
      subpath: "skills/code-review",
      fallbackSlug: "code-review",
    });

    expect(
      parseGitHubSkillUrl("https://github.com/acme/skills/blob/main/skills/writer/SKILL.md"),
    ).toMatchObject({
      kind: "repo-zip",
      owner: "acme",
      repo: "skills",
      ref: "main",
      subpath: "skills/writer",
      fallbackRawFileUrl:
        "https://raw.githubusercontent.com/acme/skills/main/skills/writer/SKILL.md",
    });

    expect(
      parseGitHubSkillUrl("https://raw.githubusercontent.com/acme/skills/main/writer/SKILL.md"),
    ).toMatchObject({
      kind: "raw-file",
      fallbackSlug: "writer",
    });

    for (const badUrl of [
      "http://github.com/acme/skills",
      "https://evil.example.com/acme/skills",
      "https://127.0.0.1/acme/skills",
      "https://user:pass@github.com/acme/skills",
      "https://github.com:8443/acme/skills",
      "https://github.com/acme/skills/tree/main/../../etc/passwd",
    ]) {
      expect(() => parseGitHubSkillUrl(badUrl)).toThrow();
    }
  });

  it.effect(
    "fetches GitHub repo ZIP with subpath, blocks non-GitHub redirects, and falls back to raw SKILL.md for blob URLs",
    () =>
      Effect.gen(function* () {
        const repoZip = buildTestZip([
          {
            name: "skills-main/skills/qa-bot/SKILL.md",
            content: "---\nname: qa-bot\ndescription: QA helper.\n---\n# QA Bot\n",
          },
          {
            name: "skills-main/skills/qa-bot/scripts/check.mjs",
            content: "console.log('ok');\n",
          },
          {
            name: "skills-main/README.md",
            content: "# Repo root\n",
          },
        ]);

        const pkg = yield* fetchGitHubSkillPackage(
          "https://github.com/acme/skills/tree/main/skills/qa-bot",
          {
            fetchImpl: (async () =>
              new Response(new Uint8Array(repoZip), {
                status: 200,
              })) as typeof fetch,
          },
        );
        expect(pkg.slug).toBe("qa-bot");
        expect(pkg.files.map((f) => f.relativePath).sort()).toEqual([
          "SKILL.md",
          "scripts/check.mjs",
        ]);

        // Redirect to non-allowlisted host is blocked (SSRF guard)
        const ssrfErr = (yield* Effect.flip(
          fetchGitHubSkillPackage("https://github.com/acme/skills/tree/main/skills/qa-bot", {
            fetchImpl: (async () =>
              new Response(null, {
                status: 302,
                headers: { location: "http://169.254.169.254/latest/meta-data/" },
              })) as typeof fetch,
          }),
        )) as AgentSkillError;
        expect(ssrfErr.code).toBe("network_error");

        // Blob /SKILL.md falls back to raw.githubusercontent.com when repo archive fails
        const rawFallbackPkg = yield* fetchGitHubSkillPackage(
          "https://github.com/acme/skills/blob/main/skills/writer/SKILL.md",
          {
            fetchImpl: (async (url: string | URL | Request) => {
              const href = String(url);
              if (href.includes("codeload.github.com")) {
                return new Response(null, { status: 404 });
              }
              return new Response(
                "---\nname: writer\ndescription: Clean writer.\n---\n# Writer\n",
                {
                  status: 200,
                },
              );
            }) as typeof fetch,
          },
        );
        expect(rawFallbackPkg.slug).toBe("writer");
        expect(rawFallbackPkg.files).toHaveLength(1);
        expect(rawFallbackPkg.partialFallback).toBe(true);
        expect(rawFallbackPkg.sourceUrl).toBe(
          "https://github.com/acme/skills/blob/main/skills/writer/SKILL.md",
        );

        // Strips sensitive query tokens from canonical sourceUrl and rejects non-standard redirect ports.
        const rawWithToken = yield* fetchGitHubSkillPackage(
          "https://raw.githubusercontent.com/acme/skills/main/writer/SKILL.md?token=ghp_secret_123",
          {
            fetchImpl: (async () =>
              new Response("---\nname: writer\ndescription: Clean writer.\n---\n# Writer\n", {
                status: 200,
              })) as typeof fetch,
          },
        );
        expect(rawWithToken.sourceUrl).toBe(
          "https://raw.githubusercontent.com/acme/skills/main/writer/SKILL.md",
        );

        const badPortRedirect = (yield* Effect.flip(
          fetchGitHubSkillPackage("https://github.com/acme/skills/tree/main/skills/qa-bot", {
            fetchImpl: (async () =>
              new Response(null, {
                status: 302,
                headers: { location: "https://github.com:8443/acme/skills" },
              })) as typeof fetch,
          }),
        )) as AgentSkillError;
        expect(badPortRedirect.code).toBe("network_error");
      }),
  );

  it("rejects malformed base64 payloads and empty SKILL.md files", () => {
    expect(() =>
      prepareSkillImportFromBase64Files([
        { relativePath: "demo/SKILL.md", contentBase64: "!!!not-valid-base64!!!" },
      ]),
    ).toThrow(/Invalid base64/);

    expect(() =>
      prepareSkillImportFromBase64Files([
        { relativePath: "demo/SKILL.md", contentBase64: Buffer.from("   \n  ").toString("base64") },
      ]),
    ).toThrow(/empty/i);
  });
});
