#!/usr/bin/env node
// The README follows SPEC §8.1 and carries every required section and fact;
// AGENTS.md, llms.txt and the skill exist and carry the bus wiring.
// Usage: node scripts/check-readme.mjs [README.md] | --self-test
// With a file argument only that README is checked.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DISCLAIMER =
  "Community plugin — not affiliated with the better-auth team.";

// SPEC §8.1 order (pitch first, then these); other sections may sit between them.
const ORDERED = [
  "Install",
  "Setup",
  "Options",
  "API",
  "Delivery guarantees",
  "What this is not (yet)",
];
// Required anywhere (the design sections the README documents).
const REQUIRED_HEADINGS = [
  "Schema",
  "Export",
  "Lifecycle",
  "Permissions",
  "Testing",
  "Outgrowing this",
  "Uninstall",
];

const ERROR_CODES = [
  "ORGANIZATION_PLUGIN_REQUIRED",
  "ACTIVITY_FORBIDDEN",
  "ACTIVITY_TYPE_INVALID",
  "ACTIVITY_TYPE_RESERVED",
  "ACTIVITY_AUDIENCE_INVALID",
  "ACTIVITY_RANGE_INVALID",
  "ACTIVITY_CURSOR_INVALID",
];

const SCHEMA_FIELDS = [
  "id",
  "type",
  "source",
  "occurredAt",
  "recordedAt",
  "organizationId",
  "audience",
  "actorType",
  "actorId",
  "userId",
  "subjectType",
  "subjectId",
  "data",
  "outcome",
  "ipAddress",
  "userAgent",
];

// Each fact: what it is, the pattern that proves it, and a sample line that
// satisfies it (the self-test builds a README from these and takes each out).
const FACTS = [
  {
    label: "options table header",
    re: /^\|\s*Option\s*\|/m,
    sample: "| Option | Default | Notes |",
  },
  {
    label: "API table with a kind column",
    re: /^\|[^\n]*\bKind\b[^\n]*\|/m,
    sample: "| `auth.api` key | Method and path | Kind | Input | Returns |",
  },
  {
    label: "wiring: activity() kept in a const",
    re: /^\s*const\s+\w+\s*=\s*activity\(/m,
    sample: "const activityPlugin = activity({})",
  },
  {
    label: "wiring: record in the createEventBus list",
    re: /createEventBus\(\[[^\]]*\.record\b[^\]]*\]\)/,
    sample: "const onEvent = createEventBus([activityPlugin.record])",
  },
  {
    label: "wiring: support({ onEvent })",
    re: /support\(\{\s*onEvent\s*\}\)/,
    sample: "plugins: [organization(), activityPlugin, support({ onEvent })]",
  },
  {
    label: "organization plugin required and listed before activity",
    re: /organization plugin[^.\n]*before[^.\n]*activity/i,
    sample:
      "The organization plugin is required and must be listed before activity.",
  },
  {
    label: "two-factor listed before activity",
    re: /two-factor plugin[^.\n]*before[^.\n]*activity/i,
    sample: "A two-factor plugin must be listed before activity.",
  },
  {
    label: "captured sign-in methods",
    re: /Captured sign-in methods:[^\n]*\bemail\b[^\n]*\bsocial\b[^\n]*\bmagic_link\b[^\n]*\btwo_factor\b[^\n]*\bpasskey\b[^\n]*\bsso\b/,
    sample:
      "Captured sign-in methods: `email`, `social`, `magic_link`, `two_factor`, `passkey` and `sso`.",
  },
  {
    label: "username and phone-number sign-ins not captured",
    re: /\/sign-in\/username[^\n]*\/sign-in\/phone-number[^\n]*not captured/,
    sample:
      "`/sign-in/username` and `/sign-in/phone-number` are not captured in 0.1.0.",
  },
  {
    label: "IP note: advanced.ipAddress.ipAddressHeaders",
    re: /advanced\.ipAddress\.ipAddressHeaders/,
    sample: "Set advanced.ipAddress.ipAddressHeaders for your proxy.",
  },
  {
    label: "IP note: recordIp",
    re: /\brecordIp\b/,
    sample: "With recordIp false nothing is stored.",
  },
  {
    label: "IP note: disableIpTracking",
    re: /\bdisableIpTracking\b/,
    sample: "better-auth's disableIpTracking also leaves them null.",
  },
  {
    label: "IP note: trustedProxies",
    re: /\btrustedProxies\b/,
    sample: "Without trustedProxies a proxy chain stores null.",
  },
  {
    label: "IP note: 127.0.0.1 fallback in dev and test",
    re: /127\.0\.0\.1/,
    sample: "In dev and test the address is 127.0.0.1.",
  },
  {
    label: "serverless note: runInBackground",
    re: /\brunInBackground\b/,
    sample: "Deferred writes go through runInBackground.",
  },
  {
    label: "serverless note: advanced.backgroundTasks.handler",
    re: /advanced\.backgroundTasks\.handler/,
    sample: "Set advanced.backgroundTasks.handler on serverless hosts.",
  },
  {
    label: "serverless note: waitUntil",
    re: /\bwaitUntil\b/,
    sample: "Pass the host's waitUntil.",
  },
  {
    label: "secondary-storage note for API keys",
    re: /secondary[- ]storage[\s\S]{0,500}API[- ]key|API[- ]key[\s\S]{0,500}secondary[- ]storage/i,
    sample:
      "An API key kept only in secondary storage is not found, so its delete row is dropped.",
  },
  {
    label: "boundary-millisecond note",
    re: /boundary millisecond[\s\S]{0,200}repeat[\s\S]{0,100}miss/,
    sample:
      "A row written into the boundary millisecond between two page requests can cause one repeat and one miss.",
  },
  {
    label: "from and to are inclusive",
    re: /`from`\s+and\s+`to`\s+are\s+(?:required\s+and\s+)?inclusive/,
    sample: "`from` and `to` are inclusive.",
  },
  {
    label: "vendor staff need a replacement authorize",
    re: /vendor staff[^.\n]*replacement\s+`?authorize/i,
    sample: "Vendor staff are admitted only by a replacement `authorize`.",
  },
  {
    label: "entitlements-gated export: deny export unless",
    re: /den(?:y|ies|ying)\s+`export`\s+unless/i,
    sample: "This one denies `export` unless the plan allows it.",
  },
  {
    label: "entitlements-gated export: auditExport feature",
    re: /hasFeature\([^)]*auditExport/,
    sample: 'await gate.hasFeature(organizationId, "auditExport")',
  },
  {
    label: "exportActivityData is for the data's owner, never an org endpoint",
    re: /exportActivityData[\s\S]{0,1200}for the data's owner, never an org endpoint/,
    sample:
      "exportActivityData returns rows an org admin may not read, so it is for the data's owner, never an org endpoint.",
  },
  {
    label: "suggested role mapping",
    re: /members get `read`;\s+admins and owners get all three/i,
    sample: "Members get `read`; admins and owners get all three.",
  },
  {
    label: "statements: read, audit, export",
    re: /\{\s*activity:\s*\["read",\s*"audit",\s*"export"\]\s*\}/,
    sample:
      '`activityStatements` is `{ activity: ["read", "audit", "export"] }`.',
  },
  {
    label: "delivery guarantee: at most once",
    re: /at most once/,
    sample: "Recording is best-effort: at most once, never retried.",
  },
  {
    label: "delivery guarantee names Pangea and WorkOS",
    re: /tamper evidence[^.\n]*Pangea[^.\n]*hosted guarantee[^.\n]*WorkOS/,
    sample:
      "For tamper evidence use Pangea; for a hosted guarantee use WorkOS.",
  },
  {
    label: "outgrowing: Retraced",
    re: /Retraced/,
    sample: "Targets: WorkOS, Retraced and Pangea.",
  },
  {
    label: "outgrowing: the 5 steps",
    re: /^1\.[^\n]*WorkOS event schemas[\s\S]*^2\.[^\n]*onRecord[\s\S]*^3\.[^\n]*exportActivityData[\s\S]*^4\.\s+Cut over[\s\S]*^5\.\s+Uninstall/m,
    sample: [
      "1. Configure WorkOS event schemas for each type.",
      "2. Run in parallel with onRecord.",
      "3. Replay exportActivityData from the start.",
      "4. Cut over.",
      "5. Uninstall.",
    ].join("\n"),
  },
  {
    label: "outgrowing: the row id is the idempotency-key",
    re: /row `id` as the `idempotency-key`/,
    sample: "forward it with the row `id` as the `idempotency-key`.",
  },
  {
    label: "export: CSV format (RFC 4180)",
    re: /RFC 4180/,
    sample: "CSV: RFC 4180 with CRLF.",
  },
  {
    label: "export: JSON Lines format",
    re: /JSON Lines/,
    sample: "JSON Lines: one object per row.",
  },
  {
    label: "lifecycle: organizationCleanup",
    re: /organizationCleanup/,
    sample: "organizationCleanup is on by default.",
  },
  {
    label: "lifecycle: deleteOrganizationData",
    re: /deleteOrganizationData\(auth, organizationId\)/,
    sample: "Call deleteOrganizationData(auth, organizationId) yourself.",
  },
  {
    label: "lifecycle: member removal keeps rows",
    re: /Member removed or left\.\*\*\s*Rows stay/,
    sample: "- **Member removed or left.** Rows stay.",
  },
  {
    label: "schema: no foreign keys on the history ids",
    re: /no foreign key/,
    sample: "`organizationId` is a plain string with no foreign key.",
  },
  {
    label: "uninstall: drop the table",
    re: /drop table "activityEvent"/,
    sample: 'drop table "activityEvent";',
  },
  {
    label: "testing: the ./testing entry",
    re: /@byo-oss\/activity\/testing/,
    sample: "The @byo-oss/activity/testing entry ships ESM and CJS.",
  },
  {
    label: "testing: flushActivity",
    re: /\bflushActivity\b/,
    sample: "Await flushActivity(auth) before you read.",
  },
  {
    label: "Tailwind @source line",
    re: /@source/,
    sample: '@source "../node_modules/@byo-oss/activity/dist";',
  },
  ...ERROR_CODES.map((code) => ({
    label: `error code ${code}`,
    re: new RegExp(`\\b${code}\\b`),
    sample: `Answers ${code}.`,
  })),
  ...SCHEMA_FIELDS.map((field) => ({
    label: `schema field ${field}`,
    re: new RegExp(`^\\|\\s*\`${field}\`\\s*\\|`, "m"),
    sample: `| \`${field}\` | string | |`,
  })),
];

// Never in a shipped doc: local paths or emoji.
const FORBIDDEN = [
  ["a home path", /\/home\//],
  ["an emoji", /\p{Extended_Pictographic}/u],
];

export function forbiddenIn(text, name) {
  const errors = [];
  for (const [label, re] of FORBIDDEN) {
    const m = re.exec(text);
    if (m) {
      const line = text.slice(0, m.index).split("\n").length;
      errors.push(`${name}:${line}: contains ${label}`);
    }
  }
  return errors;
}

export function checkReadme(text) {
  const errors = [];
  const lines = text.split("\n");
  const headings = lines
    .map((l, i) => ({ m: /^#{2,3}\s+(.+?)\s*$/.exec(l), i }))
    .filter((h) => h.m)
    .map((h) => ({ title: h.m[1], line: h.i }));
  const find = (name) =>
    headings.find(
      (h) =>
        h.title === name ||
        h.title.startsWith(`${name} `) ||
        h.title.startsWith(`${name}:`),
    );
  if (!/^#\s+\S/.test(lines[0] ?? ""))
    errors.push("first line must be the `# ` title");
  const top = lines.slice(0, 20).join("\n");
  if (!top.includes(DISCLAIMER))
    errors.push(
      `disclaimer (SPEC 1.4) not in the first 20 lines: "${DISCLAIMER}"`,
    );
  let last = -1;
  for (const name of ORDERED) {
    const h = find(name);
    if (!h) {
      errors.push(`missing section "## ${name}"`);
      continue;
    }
    if (h.line < last)
      errors.push(`section "## ${name}" is out of SPEC §8.1 order`);
    last = Math.max(last, h.line);
  }
  for (const name of REQUIRED_HEADINGS)
    if (!find(name)) errors.push(`missing section "## ${name}"`);
  for (const { label, re } of FACTS)
    if (!re.test(text)) errors.push(`missing: ${label}`);
  errors.push(...forbiddenIn(text, "README.md"));
  return errors;
}

/** The companion docs: present, clean, and carrying the bus wiring. */
export function checkCompanions(read) {
  const errors = [];
  const wiring = [
    ["activity() in a const", /^\s*const\s+\w+\s*=\s*activity\(/m],
    ["record in the createEventBus list", FACTS[3].re],
    ["support({ onEvent })", FACTS[4].re],
  ];
  for (const name of [
    "AGENTS.md",
    "llms.txt",
    "skills/byo-activity/SKILL.md",
  ]) {
    const text = read(name);
    if (text === null) {
      errors.push(`${name} is missing`);
      continue;
    }
    errors.push(...forbiddenIn(text, name));
    for (const [label, re] of wiring)
      if (!re.test(text))
        errors.push(`${name}: missing the wiring sample (${label})`);
  }
  const skill = read("skills/byo-activity/SKILL.md");
  if (
    skill !== null &&
    !/^---\nname: byo-activity\ndescription: \S[^\n]*\n---\n/.test(skill)
  )
    errors.push(
      "skills/byo-activity/SKILL.md: frontmatter must be `name: byo-activity` and a one-line `description:`",
    );
  const pkg = read("package.json");
  if (pkg !== null) {
    const files = JSON.parse(pkg).files ?? [];
    for (const entry of ["llms.txt", "skills"])
      if (!files.includes(entry))
        errors.push(`package.json "files" must include "${entry}"`);
  }
  return errors;
}

function selfTest() {
  const headings = [...ORDERED, ...REQUIRED_HEADINGS];
  // pitch, disclaimer, then each heading in SPEC order, then every fact
  const doc = (facts = FACTS, heads = headings) =>
    [
      "# @byo-oss/activity",
      "",
      "An activity feed and audit log for better-auth.",
      "",
      `> ${DISCLAIMER}`,
      "",
      ...heads.flatMap((h) => [`## ${h}`, ""]),
      ...facts.map((f) => f.sample),
    ].join("\n");
  const good = doc();
  const cases = [["a complete README passes", good, 0]];
  cases.push(["a missing disclaimer fails", good.replace(DISCLAIMER, "x"), 1]);
  for (const name of headings)
    cases.push([
      `a missing "${name}" section fails`,
      good.replace(`## ${name}`, "## Renamed"),
      1,
    ]);
  cases.push([
    "an out-of-order Install fails",
    doc(FACTS, [...headings.filter((h) => h !== "Install"), "Install"]),
    1,
  ]);
  for (const fact of FACTS) {
    if (good.split(fact.sample).length !== 2) {
      console.log(
        `FAIL sample of "${fact.label}" is not unique in the fixture`,
      );
      process.exit(1);
    }
    cases.push([
      `a README without "${fact.label}" fails`,
      good.replace(fact.sample, ""),
      1,
    ]);
  }
  for (const [label, bad] of [
    ["a home path", "/home/someone/app"],
    ["an emoji", "done \u{2705}"],
  ])
    cases.push([`${label} fails`, `${good}\n${bad}`, 1]);

  let ok = true;
  const report = (name, pass, detail = "") => {
    console.log(`${pass ? "ok  " : "FAIL"} ${name}${pass ? "" : detail}`);
    ok &&= pass;
  };
  for (const [name, text, expectErrors] of cases) {
    const n = checkReadme(text).length;
    const pass = expectErrors === 0 ? n === 0 : n > 0;
    report(name, pass, ` (${n} errors)`);
  }

  // the facts reach the right label: removing one reports exactly that label
  for (const fact of FACTS) {
    const errors = checkReadme(good.replace(fact.sample, ""));
    report(
      `"${fact.label}" is reported by name`,
      errors.some((e) => e === `missing: ${fact.label}`),
    );
  }

  const files = {
    "AGENTS.md": `${good}\n`,
    "llms.txt": `${good}\n`,
    "skills/byo-activity/SKILL.md": `---\nname: byo-activity\ndescription: x\n---\n${good}\n`,
    "package.json": JSON.stringify({ files: ["dist", "llms.txt", "skills"] }),
  };
  const wired = [
    "const activityPlugin = activity({})",
    "createEventBus([activityPlugin.record])",
    "support({ onEvent })",
  ].join("\n");
  const withWiring = Object.fromEntries(
    Object.entries(files).map(([k, v]) => [
      k,
      k === "package.json" ? v : `${v}\n${wired}`,
    ]),
  );
  const read = (map) => (name) => map[name] ?? null;
  report(
    "companion docs with wiring pass",
    checkCompanions(read(withWiring)).length === 0,
  );
  report(
    "a missing llms.txt fails",
    checkCompanions(read({ ...withWiring, "llms.txt": undefined })).length > 0,
  );
  report(
    "a companion without the wiring fails",
    checkCompanions(read({ ...withWiring, "AGENTS.md": "# no wiring here\n" }))
      .length > 0,
  );
  report(
    "a skill without frontmatter fails",
    checkCompanions(
      read({ ...withWiring, "skills/byo-activity/SKILL.md": wired }),
    ).length > 0,
  );
  report(
    "a package.json without skills in files fails",
    checkCompanions(
      read({
        ...withWiring,
        "package.json": JSON.stringify({ files: ["dist", "llms.txt"] }),
      }),
    ).length > 0,
  );

  console.log(
    ok ? "check-readme self-test: ok" : "check-readme self-test: FAILED",
  );
  process.exit(ok ? 0 : 1);
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const arg = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const file = arg ?? "README.md";
  const readIn = (name) => {
    const path = join(ROOT, name);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  let text;
  try {
    text = readFileSync(arg ?? join(ROOT, file), "utf8");
  } catch {
    console.error(`check-readme: ${file} not found`);
    process.exit(1);
  }
  const errors = [
    ...checkReadme(text),
    ...(arg ? [] : checkCompanions(readIn)),
  ];
  for (const e of errors) console.error(`check-readme: ${e}`);
  console.log(
    errors.length
      ? `check-readme: ${errors.length} problem(s)`
      : "check-readme: ok",
  );
  process.exit(errors.length ? 1 : 0);
}
