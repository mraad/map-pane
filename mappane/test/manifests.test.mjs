// The Claude Code plugin, the Codex plugin and the Pi package ship one version; bump them together.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const version = (path) => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")).version;

// The code-mode helper is copied into the skill, the code-mode guide and the HTML manual: keep the three the same.
test("the three copies of the code-mode helper are the same", () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  const helper = (path) => read(path).match(/^const parse = \(r\) => \{\n[\s\S]*?\nconst map = async .*$/m)?.[0];
  const copies = [".agents/skills/map-pane/SKILL.md", "docs/code-mode.md", "docs/guide.html"].map(helper);
  assert.ok(copies[0], "the skill has the helper");
  for (const copy of copies) assert.equal(copy, copies[0]);
});

// "ArcGIS" is a trademark: no name we own may contain it. SDK identifiers and plain mentions are fine.
test("no name we own contains arcgis", () => {
  const root = new URL("../../", import.meta.url);
  const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  const names = [...files]; // folders and files
  const collect = (value) => {
    if (Array.isArray(value)) return value.forEach(collect);
    if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
      if (["name", "displayName", "title"].includes(key) && typeof child === "string") names.push(child);
      else collect(child);
    }
  };
  for (const path of ["package.json", ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".codex-plugin/plugin.json", ".agents/plugins/marketplace.json"])
    collect(JSON.parse(readFileSync(new URL(path, root), "utf8")));
  // Env vars, headers and page titles in our code and skill.
  for (const file of files.filter((f) => /^(mappane|\.agents)\/.*\.(mjs|js|html|cmd|md)$|^mappane\/bin\//.test(f))) {
    const text = readFileSync(new URL(file, root), "utf8");
    for (const [name] of text.matchAll(/\bMAP_PANE_\w+|["'`]x-[\w-]+["'`]|<title>[^<]*/gi)) names.push(name);
  }
  names.push(readFileSync(new URL(".agents/skills/map-pane/SKILL.md", root), "utf8").match(/^name: (.*)$/m)[1]);
  assert.deepEqual(names.filter((name) => /arcgis/i.test(name)), []);
});

test("every manifest has the same version", () => {
  const versions = ["package.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"].map(version);
  assert.deepEqual(new Set(versions).size, 1, versions.join(", "));
});

// Agent Skills authoring rules (platform.claude.com, "Skill authoring best practices").
test("the skill follows the authoring rules", () => {
  const dir = new URL("../../.agents/skills/map-pane/", import.meta.url);
  const text = readFileSync(new URL("SKILL.md", dir), "utf8");
  const [, front, body] = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const name = front.match(/^name: (.*)$/m)[1], description = front.match(/^description: (.*)$/m)[1];
  assert.match(name, /^[a-z0-9-]{1,64}$/);
  assert.doesNotMatch(name, /anthropic|claude/);
  assert.ok(description.length <= 1024, `description has ${description.length} characters`);
  assert.doesNotMatch(description, /<[a-z]/i, "no XML tags");
  assert.match(description, /^[A-Z][a-z]+s\b/, "third person: starts with a verb such as 'Opens'");
  assert.ok(body.split("\n").length < 500, "body under 500 lines");
  // Every referenced doc resolves from the skill folder and, past 100 lines, has a table of contents.
  for (const [, ref] of body.matchAll(/`((?:\.\.\/)+docs\/[\w-]+\.md)`/g)) {
    const doc = readFileSync(new URL(ref, dir), "utf8");
    if (doc.split("\n").length > 100) assert.match(doc, /^## Contents$/m, `${ref} has a table of contents`);
  }
  assert.doesNotMatch(body, /\((?:`)?docs\//, "doc references start with ../../../docs/");
});
