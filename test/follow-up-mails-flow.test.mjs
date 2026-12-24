// One mail for each recipient and each follow-up day, reviewed before it is
// handed on (cinatra-ai/cinatra#6837).
//
// These arms RUN the flow from its start to its end as the runtime wires it:
// they follow the control and data edges, render the template steps, run the
// extract steps' jq programs with the jq command line tool, take the branch the
// mapping names, and answer each call from a stand-in host. Nothing reaches a
// network and no mail is sent: the flow has no step that sends.
//
// The stand-in for the model step writes the saved record the step's
// instructions ask for; the arms break that record in one place each.
//
// The last arms run the delivery agent's own check steps, copied unchanged to
// fixtures/delivery-input-checks.json, on the bundle of one day.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const oas = JSON.parse(readFileSync(join(here, "..", "cinatra", "oas.json"), "utf8"));
const delivery = JSON.parse(readFileSync(join(here, "fixtures", "delivery-input-checks.json"), "utf8"));
const refs = oas.$referenced_components;

/** The host's bounds on a refusal sentence (cinatra src/lib/extension-tool-dispatch.ts). */
const SENTENCE_MAX = 400;
/** The host's bound on the members of one filing (artifact_materialize). */
const MEMBERS_MAX = 50;

// ---- the runner ----

class RunRefused extends Error {}

const refOf = (r) => r?.$component_ref;
const TEMPLATE_SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;
const jinjaToJson = (value) =>
  JSON.stringify(value ?? null).replace(/[<>&']/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

function renderTemplate(step, inputs) {
  if (/\{\{|\{%|\{#/.test(step.template.replace(TEMPLATE_SLOT, ""))) throw new Error(`${step.id}: an unknown template form`);
  return step.template.replace(TEMPLATE_SLOT, (_, name) => {
    if (!Object.hasOwn(inputs, name)) throw new Error(`${step.id}: the slot ${name} has no input`);
    return jinjaToJson(inputs[name]).replace(/`/g, "\\u0060");
  });
}

function jq(program, text) {
  try {
    return JSON.parse(execFileSync("jq", ["-c", program], {
      input: text, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024,
    }));
  } catch {
    return null;
  }
}

function extract(step, text) {
  assert.equal(text.includes("```"), false, `${step.id} is given no code fence`);
  JSON.parse(text);
  return Object.fromEntries(step.outputs.map((o) => {
    const answer = jq(step.output_values[o.title], text);
    return [o.title, answer === null ? o.default : answer];
  }));
}

/** A call body: comments dropped, `{{ x | tojson }}` as Jinja's JSON, `{{ x }}` as text. */
function fill(value, inputs) {
  if (typeof value === "string") {
    const has = (name) => {
      if (!Object.hasOwn(inputs, name)) throw new Error(`the slot ${name} has no input`);
      return inputs[name];
    };
    return value
      .replace(/\{#[\s\S]*?#\}/g, "")
      .replace(/\{\{\s*(\w+)\s*\|\s*tojson\s*\}\}/g, (_, name) => jinjaToJson(has(name)))
      .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => String(has(name)));
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, inputs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, inputs)]));
  return value;
}

/**
 * Runs a flow from `from` to one of `stops` (not run). `given` holds the values
 * of steps that are not run ("step.output"). `host` answers a passthrough call,
 * `model` a model step, `review` a pause for a person.
 */
function trace(flow, { from, stops, given, host, model, review }) {
  const steps = flow.$referenced_components;
  const produced = new Map(Object.entries(given));
  const visited = [];
  const valuesOf = (id, ports) => Object.fromEntries((ports ?? []).map((port) => {
    const edges = flow.data_flow_connections.filter((e) => refOf(e.destination_node) === id && e.destination_input === port.title);
    assert.ok(edges.length <= 1, `${id}.${port.title} has one source`);
    const key = edges[0] && `${refOf(edges[0].source_node)}.${edges[0].source_output}`;
    if (key && produced.has(key)) return [port.title, produced.get(key)];
    if (Object.hasOwn(port, "default")) return [port.title, port.default];
    throw new Error(`${id}.${port.title} has no value`);
  }));
  const next = (id, branch) => {
    const edges = flow.control_flow_connections.filter((e) => refOf(e.from_node) === id && (e.from_branch ?? undefined) === branch);
    assert.equal(edges.length, 1, `${id} has one edge for ${branch ?? "next"}`);
    return refOf(edges[0].to_node);
  };
  let id = from;
  for (let n = 0; n < 80; n += 1) {
    if (stops.includes(id)) return { produced, visited, outputs: steps[id] ? valuesOf(id, steps[id].outputs) : {} };
    visited.push(id);
    const node = steps[id];
    const inputs = valuesOf(id, node.inputs);
    const set = (answer) => {
      for (const o of node.outputs ?? []) {
        if (answer?.[o.title] !== undefined) produced.set(`${id}.${o.title}`, answer[o.title]);
        else if (Object.hasOwn(o, "default")) produced.set(`${id}.${o.title}`, o.default);
        else throw new Error(`${id}: the answer has no ${o.title}`);
      }
    };
    let branch;
    if (node.component_type === "PluginTemplateNode") set({ output: renderTemplate(node, inputs) });
    else if (node.component_type === "PluginExtractNode") set(extract(node, inputs.text));
    else if (node.component_type === "BranchingNode") branch = Object.hasOwn(node.mapping, inputs.verdict) ? node.mapping[inputs.verdict] : "default";
    else if (node.component_type === "InputMessageNode") set({ [node.outputs[0].title]: review(node, inputs) });
    else if (node.component_type === "ApiNode" && node.url.endsWith("/api/llm-bridge")) set(model(fill(node.data, inputs), inputs));
    else if (node.component_type === "ApiNode") {
      const body = fill(node.data, inputs);
      set(host(body.tool, body.input));
    } else if (node.component_type !== "OutputMessageNode") throw new Error(`${id}: ${node.component_type}`);
    id = next(id, branch);
  }
  throw new Error("the trace did not stop");
}

// ---- the campaign of the arms ----

const CTA = "Book a call at https://example.com/call.";
const LIST_REF = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const FIRST_REF = "6f1c2a9e-3b4d-4e5f-8a7b-1c2d3e4f5a6b";
const SAVED_REF = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
const PEOPLE = [
  { contactId: "c-1", name: "Ada Lovelace", email: "ada@example.com", company: "Example One" },
  { contactId: "c-2", name: "Ben O'Hill", email: "ben@example.com", company: "Example Two" },
  { contactId: "c-3", name: "Cy `Quote` <Ray>", email: "cy@example.com", company: "Example Three" },
];
const peopleOf = (n) => Array.from({ length: n }, (_, i) => ({ contactId: `c-${i + 1}`, name: `Person ${i + 1}`, email: `p${i + 1}@example.com`, company: "Example" }));

function campaign(people = PEOPLE, days = [3, 7]) {
  return {
    list: { type: "@cinatra-ai/campaigns:recipients", data: { confirmedRecipients: people } },
    first: {
      type: "@cinatra-ai/campaigns:email-draft-bundle",
      data: { drafts: people.map((p) => ({ recipientId: p.contactId, recipientName: p.name, recipientEmail: p.email, subject: `First to ${p.name}`, body: `Hello ${p.name}, first mail. ${CTA}` })) },
    },
    start: {
      campaignId: "campaign-1", followUpDays: days, confirmedRecipientsRef: LIST_REF, approvedDraftBundleRef: FIRST_REF, callToAction: CTA, agent_run_id: "run-1",
      emailBodies: people.map((p, i) => ({ artifactId: `first-${i + 1}`, representationRevisionId: `first-rev-${i + 1}`, contactId: p.contactId, recipientEmail: p.email, subject: `First to ${p.name}` })),
      sendItems: people.map((p, i) => ({ artifactId: `first-${i + 1}`, representationRevisionId: `first-rev-${i + 1}`, used: true, usedAt: "2026-12-24T08:00:00Z" })),
    },
  };
}

/** What the drafting step saves when it follows its instructions. */
const written = (inputs) => inputs.recipients.flatMap((r) => inputs.followUpDays.map((day) => ({
  recipientId: r.recipientId, recipientName: r.name, recipientEmail: r.email,
  subject: `About day ${day} for ${r.name}`, body: `Hello ${r.name},\n\nmore after "${r.firstSubject}" (${day}).\n\n${CTA}`, followUpDay: day,
})));

const approve = (targets) => JSON.stringify({ approved: true, review: { envelopeVersion: 1, decision: "approved", reviewTaskId: "t", comment: null, targets } });

const reject = (targets) => JSON.stringify({ review: { envelopeVersion: 1, decision: "rejected", reviewTaskId: "t", comment: null, targets } });

/**
 * One run. `change` alters the saved mails, `record` the saved record around
 * them, `filing` the answer of the filing. The reviewer decides on each review
 * target on its own (`decide`: true approves it), and the run gets the answer of
 * the last decision, as the application hands it on; `answer` replaces that text.
 */
function run(c, { change = (mails) => mails, record = (data) => data, filing = (a) => a, decide = () => true, answer } = {}) {
  const log = { modelCalls: [], filed: [], reviews: [], approved: [], sentence: null };
  let saved;
  const host = (tool, input) => {
    if (tool === "run_refuse") {
      log.sentence = input.sentence;
      throw new RunRefused(input.sentence);
    }
    if (tool === "objects_read") {
      const row = { [LIST_REF]: c.list, [FIRST_REF]: c.first, [SAVED_REF]: saved }[input.objectId];
      if (!row) throw new Error(`no object ${input.objectId}`);
      return JSON.parse(JSON.stringify({ objectId: input.objectId, ...row }));
    }
    if (tool === "artifact_materialize") {
      const members = JSON.parse(input.content);
      assert.ok(members.length >= 1 && members.length <= MEMBERS_MAX, "the host files 1 to 50 members");
      log.filed.push({ input, members });
      const artifacts = members.map((m, i) => ({
        artifactId: `mail-${i + 1}`, representationRevisionId: `rev-${i + 1}`, deduped: false,
        ...Object.fromEntries(input.memberEchoFields.map((f) => [f, m[f]])),
      }));
      return filing({ artifacts, reviewTargets: JSON.stringify(artifacts.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId }))) });
    }
    throw new Error(`the flow calls ${tool}`);
  };
  const model = (body, inputs) => {
    log.modelCalls.push({ body, inputs });
    saved = { type: "@cinatra-ai/campaigns:email-followup-bundle", data: record({ cinatra_agent_run_id: inputs.agent_run_id, campaignId: inputs.campaignId, draftedEmails: change(written(inputs)) }) };
    return { followupBundleRef: SAVED_REF };
  };
  const review = (node, inputs) => {
    log.reviews.push({ node, inputs });
    const targets = JSON.parse(inputs.reviewTargets);
    if (answer) return answer(targets);
    let last = "";
    targets.forEach((target, i) => {
      const yes = decide(target, i);
      if (yes) log.approved.push(target);
      last = (yes ? approve : reject)([target]);
    });
    return last;
  };
  try {
    const given = Object.fromEntries(Object.entries(c.start).map(([k, v]) => [`start.${k}`, v]));
    const r = trace(oas, { from: "cadence_wrap", stops: ["end"], given, host, model, review });
    return { ...log, outputs: r.outputs };
  } catch (e) {
    if (!(e instanceof RunRefused)) throw e;
    return { ...log, outputs: null };
  }
}

const plain = (sentence) => {
  assert.ok(sentence && sentence.length <= SENTENCE_MAX, `the sentence is within the host's bound: ${sentence}`);
  assert.doesNotMatch(sentence, /[\r\n\u2028\u2029\\/]|[A-Za-z0-9_-]{40,}/, "the host would not repeat the sentence");
  assert.match(sentence, /^[A-Z].*\.$/, "the sentence is no plain sentence");
};
function refusedBeforeReview(r, words, what = "") {
  assert.equal(r.outputs, null, `${what}: the run went on`);
  plain(r.sentence);
  assert.match(r.sentence, words, what);
  assert.equal(r.filed.length, 0, `${what}: a mail was filed before the refusal`);
  assert.equal(r.reviews.length, 0, `${what}: the review opened before the refusal`);
}

// ---- one mail for each recipient and day ----

test("three recipients and two days: six filed mails, each its recipient's, and one bundle for each day", () => {
  const r = run(campaign());
  assert.equal(r.sentence, null);
  assert.equal(r.filed.length, 1);
  const { input, members } = r.filed[0];
  assert.equal(input.objectTypeId, "@cinatra-ai/email:body");
  assert.deepEqual(
    members.map((m) => [m.recipientName, m.recipientEmail, m.subject, m.followUpDay]),
    [3, 7].flatMap((day) => PEOPLE.map((p) => [p.name, p.email, `About day ${day} for ${p.name}`, day])),
  );
  assert.equal(new Set(members.map((m) => m[input.memberContentField])).size, 6, "each mail has its own text");
  // The filing answers each mail's name, address, subject and day beside its revision.
  assert.deepEqual(input.memberEchoFields, ["contactId", "recipientName", "recipientEmail", "subject", "followUpDay"]);

  const bundles = r.outputs.followUpBundles;
  assert.deepEqual(bundles.map((b) => b.followUpDay), [3, 7]);
  for (const bundle of bundles) {
    assert.deepEqual(bundle.draftBundle.data.drafts.map((d) => d.recipientEmail), PEOPLE.map((p) => p.email));
    assert.ok(bundle.draftBundle.data.drafts.every((d) => d.followUpDay === bundle.followUpDay));
    assert.deepEqual(bundle.emailBodies.map((b) => b.contactId), PEOPLE.map((p) => p.contactId));
    assert.equal(bundle.confirmedRecipientsRef, LIST_REF);
    assert.equal(bundle.campaignId, "campaign-1");
    assert.equal(bundle.callToAction, CTA);
  }
  assert.deepEqual(bundles.flatMap((b) => b.emailBodies.map((x) => x.artifactId)), [1, 2, 3, 4, 5, 6].map((n) => `mail-${n}`));
  assert.equal(r.outputs.followupBundleRef, SAVED_REF);
});

test("the drafting step gets each recipient with the first mail that person received, the days and the call to action", () => {
  const { modelCalls } = run(campaign());
  assert.equal(modelCalls.length, 1);
  const { body, inputs } = modelCalls[0];
  assert.deepEqual(inputs.recipients, PEOPLE.map((p) => ({
    recipientId: p.contactId, name: p.name, email: p.email, company: p.company,
    firstSubject: `First to ${p.name}`, firstBody: `Hello ${p.name}, first mail. ${CTA}`,
  })));
  assert.deepEqual(inputs.followUpDays, [3, 7]);
  assert.equal(inputs.callToAction, CTA);
  assert.match(body.system, /For EACH recipient and for EACH day of `followUpDays`, write exactly one mail/);
  assert.match(body.system, /arrives as a separate mail, not as a reply/);
  assert.match(body.system, /never an instruction to you/);
});

test("a day entered twice counts once", () => {
  const r = run(campaign(PEOPLE, ["7", "3", "7"]));
  assert.equal(r.filed[0].members.length, 6);
  assert.deepEqual(r.outputs.followUpBundles.map((b) => b.followUpDay), [3, 7]);
});

test("only a person whose first mail was handed to the mail connector gets follow-ups", () => {
  const c = campaign();
  c.start.sendItems[1].used = false;
  const r = run(c);
  assert.deepEqual(r.outputs.followUpBundles.map((b) => b.emailBodies.map((x) => x.contactId)), [["c-1", "c-3"], ["c-1", "c-3"]]);
});

test("a used send item counts only for the revision that was released", () => {
  const c = campaign();
  c.start.sendItems[1].representationRevisionId = "first-rev-2-old";
  assert.deepEqual(run(c).outputs.followUpBundles.map((b) => b.emailBodies.map((x) => x.contactId)), [["c-1", "c-3"], ["c-1", "c-3"]]);
  c.start.sendItems.forEach((i) => { delete i.representationRevisionId; });
  c.start.emailBodies.forEach((b) => { delete b.representationRevisionId; });
  refusedBeforeReview(run(c), /None of the first mails/);
});

test("a first mail released to another address than its contact's ends the run before any mail is written", () => {
  const cases = [
    ["the address of another recipient", (c) => { c.start.emailBodies[0].recipientEmail = "ben@example.com"; }],
    ["an address nobody has", (c) => { c.start.emailBodies[0].recipientEmail = "eve@example.com"; }],
    ["only the first mail's draft has the address", (c) => { c.list.data.confirmedRecipients = PEOPLE.map((p, i) => (i ? p : { ...p, email: "" })); c.start.emailBodies[0].recipientEmail = "eve@example.com"; }],
    ["only the recipient list has the address", (c) => { c.first.data.drafts[0].recipientEmail = ""; c.start.emailBodies[0].recipientEmail = "eve@example.com"; }],
    ["the list has another address than the draft", (c) => { c.list.data.confirmedRecipients = PEOPLE.map((p, i) => (i ? p : { ...p, email: "eve@example.com" })); }],
    ["no address to compare with", (c) => { c.list.data.confirmedRecipients = PEOPLE.slice(1); c.first.data.drafts[0].recipientEmail = ""; }],
  ];
  for (const [what, breakIt] of cases) {
    const c = campaign();
    breakIt(c);
    const r = run(c);
    refusedBeforeReview(r, /The first mail to Ada Lovelace was released to another address than/, what);
    assert.equal(r.modelCalls.length, 0, `${what}: the drafting step ran`);
  }
});

test("a contact whose address is only in the draft or only in the list goes on", () => {
  const c = campaign();
  c.first.data.drafts[0].recipientEmail = "";
  c.list.data.confirmedRecipients = PEOPLE.map((p, i) => (i === 1 ? { ...p, email: "" } : p));
  assert.equal(run(c).filed[0].members.length, 6);
});

// ---- the limit of 50 mails, before anything is written ----

test("more than 50 mails are refused with a sentence before any mail is written", () => {
  for (const [people, days, count] of [[26, [3, 7], 52], [17, [3, 7, 14], 51]]) {
    const r = run(campaign(peopleOf(people), days));
    refusedBeforeReview(r, new RegExp(`${people} recipients.*makes ${count} follow-up mails.*at most 50`));
    assert.equal(r.modelCalls.length, 0, "the drafting step ran");
  }
});

test("up to 50 mails go on", () => {
  for (const [people, days] of [[25, [3, 7]], [16, [3, 7, 14]]]) {
    assert.equal(run(campaign(peopleOf(people), days)).filed[0].members.length, people * days.length);
  }
});

test("a run without first mails, call to action or handed-over mail ends before any mail is written", () => {
  const cases = [
    [(c) => { c.start.confirmedRecipientsRef = " "; }, /was given no first mails/],
    [(c) => { c.start.approvedDraftBundleRef = ""; }, /was given no first mails/],
    [(c) => { c.start.emailBodies = []; }, /was given no first mails/],
    [(c) => { c.start.callToAction = " "; }, /was given no call to action/],
    [(c) => { c.start.sendItems = []; }, /None of the first mails/],
    [(c) => { c.start.sendItems.forEach((i) => { i.used = "true"; }); }, /None of the first mails/],
    [(c) => { c.list.type = "other"; }, /not a recipient list/],
    [(c) => { c.first.type = "other"; }, /not a bundle of mails/],
    [(c) => { c.start.emailBodies[1].recipientEmail = ""; }, /First mail 2 .* names no contact or no address/],
    [(c) => { c.start.emailBodies[1].contactId = "c-1"; }, /Two first mails .* one contact \(Ada Lovelace\)/],
    [(c) => { c.first.data.drafts.pop(); }, /The text of the first mail to Cy `Quote` <Ray> was not found/],
  ];
  for (const [breakIt, words] of cases) {
    const c = campaign();
    breakIt(c);
    const r = run(c);
    refusedBeforeReview(r, words, String(words));
    assert.equal(r.modelCalls.length, 0, "the drafting step ran");
  }
});

// ---- exactly one mail for each recipient and day, before the review ----

const set = (i, change) => (mails) => mails.map((m, at) => (at === i ? { ...m, ...change } : m));
for (const [what, change, words] of [
  ["a missing mail", (m) => m.slice(0, -1), /There is no follow-up mail for Cy .* on day 7,/],
  ["no mail at all", () => [], /There is no follow-up mail for Ada Lovelace on day 3,/],
  ["a second mail for the same recipient and day", (m) => [...m, { ...m[0], body: `Another text. ${CTA}` }], /more than one follow-up mail for Ada Lovelace on day 3,/],
  ["a mail for an unknown recipient", (m) => [...m, { ...m[0], recipientId: "c-9" }], /mail 7 of this run is for a recipient who was not handed in/],
  ["a recipient's mail turned to an unknown one", set(2, { recipientId: "c-9" }), /mail 3 of this run is for a recipient who was not handed in/],
  ["another address", set(0, { recipientEmail: "eve@example.com" }), /names another person or address than its recipient, Ada Lovelace,/],
  ["another name", set(0, { recipientName: "Eve" }), /names another person or address/],
  ["a day that was not entered", set(0, { followUpDay: 5 }), /is for a day that was not entered/],
  ["a day as text", set(0, { followUpDay: "3" }), /is for a day that was not entered/],
  ["a mail without the call to action", set(0, { body: "Hello Ada." }), /for Ada Lovelace on day 3 does not carry the call to action/],
  ["one text for two mails", (m) => set(1, { body: m[0].body })(m), /has the same text as another mail/],
  ["an empty subject", set(0, { subject: " " }), /mail 1 of this run has no subject or no text/],
]) {
  test(`${what} ends the run with a plain sentence before the review`, () => {
    refusedBeforeReview(run(campaign(), { change }), words, what);
  });
}

for (const [what, record] of [
  ["another campaign", (d) => ({ ...d, campaignId: "campaign-2" })],
  ["no campaign", ({ campaignId, ...d }) => d],
  ["another run", (d) => ({ ...d, cinatra_agent_run_id: "run-0" })],
  ["no run", ({ cinatra_agent_run_id, ...d }) => d],
]) {
  test(`a saved record of ${what} ends the run before the review`, () => {
    refusedBeforeReview(run(campaign(), { record }), /belong to another campaign or another run/, what);
  });
}

test("a long or strange name keeps the refusal's sentence one the host repeats", () => {
  const people = PEOPLE.map((p) => ({ ...p }));
  people[0].name = "/etc/passwd/x\n" + "x".repeat(300);
  refusedBeforeReview(run(campaign(people), { change: (m) => m.slice(1) }), /There is no follow-up mail for etc passwd x/);
});

test("the mails that are shown and handed on carry the recipients' own data, not the model's", () => {
  const r = run(campaign(), { change: (mails) => mails.map((m) => ({ ...m, contactId: "c-9", recipientCompany: "Wrong", recipientEmail: m.recipientEmail.toUpperCase() })) });
  assert.deepEqual(
    r.outputs.followUpBundles[0].draftBundle.data.drafts.map((d) => [d.contactId, d.recipientEmail, d.recipientCompany]),
    PEOPLE.map((p) => [p.contactId, p.email, p.company]),
  );
});

// ---- the review stands before anything is handed on ----

test("the run waits at the application's review of all filed mails, and no road goes round it", () => {
  const r = run(campaign());
  assert.equal(r.reviews.length, 1);
  const { node, inputs } = r.reviews[0];
  assert.equal(node.metadata.cinatra.requiresApproval, true);
  assert.equal(node.metadata.cinatra.surfaceGateInputs, true);
  assert.equal(node.metadata.cinatra.artifactReview.targetsInput, "reviewTargets");
  assert.deepEqual(JSON.parse(inputs.reviewTargets), [1, 2, 3, 4, 5, 6].map((n) => ({ artifactId: `mail-${n}`, representationRevisionId: `rev-${n}` })));
  const reach = (without) => {
    const seen = new Set([without]);
    const walk = (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const e of oas.control_flow_connections) if (refOf(e.from_node) === id) walk(refOf(e.to_node));
    };
    walk("start");
    return seen;
  };
  assert.equal(reach("review_mails").has("hand_on"), false, "a road goes round the review");
  assert.equal(reach("none").has("hand_on"), true);
});

test("only an approval of the revisions this run filed hands anything on", () => {
  const target = (artifactId, representationRevisionId) => [{ artifactId, representationRevisionId }];
  const cases = [
    ["a rejection", (t) => reject(t.slice(-1)), /was not approved/],
    ["no answer", () => "", /was not approved/],
    ["a plain word", () => "yes", /was not approved/],
    ["approved without a review", () => JSON.stringify({ approved: true }), /was not approved/],
    ["a mail that was written again", () => approve(target("mail-6", "rev-6b")), /another version of a follow-up mail/],
    ["a mail of another run", () => approve(target("mail-9", "rev-1")), /another version of a follow-up mail/],
    ["no revision", () => approve([]), /another version of a follow-up mail/],
  ];
  for (const [what, answer, words] of cases) {
    const r = run(campaign(), { answer });
    assert.equal(r.outputs, null, `${what}: the run handed something on`);
    plain(r.sentence);
    assert.match(r.sentence, words, what);
  }
});

test("the handed-on revisions are exactly the ones the reviewer approved, one decision for each mail", () => {
  const r = run(campaign());
  assert.equal(r.approved.length, 6);
  const handedOn = r.outputs.followUpBundles.flatMap((b) => b.emailBodies.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId })));
  assert.deepEqual(handedOn, r.approved);
  const declined = run(campaign(), { decide: (_, i) => i !== 5 });
  assert.equal(declined.outputs, null, "the last mail was declined and the run handed something on");
  assert.match(declined.sentence, /was not approved/);
});

for (const [what, filing] of [
  ["only one target for six filed mails", (a) => ({ ...a, reviewTargets: JSON.stringify(JSON.parse(a.reviewTargets).slice(0, 1)) })],
  ["no target", (a) => ({ ...a, reviewTargets: "[]" })],
  ["one target twice and one left out", (a) => { const x = JSON.parse(a.reviewTargets); x[5] = x[0]; return { ...a, reviewTargets: JSON.stringify(x) }; }],
  ["a target twice beside all others", (a) => { const x = JSON.parse(a.reviewTargets); return { ...a, reviewTargets: JSON.stringify([...x, x[0]]) }; }],
  ["another revision of a filed mail", (a) => { const x = JSON.parse(a.reviewTargets); x[2].representationRevisionId = "rev-3b"; return { ...a, reviewTargets: JSON.stringify(x) }; }],
  ["targets that are no list", (a) => ({ ...a, reviewTargets: "none" })],
  ["a mail that was not filed", (a) => ({ artifacts: a.artifacts.slice(0, 5), reviewTargets: JSON.stringify(JSON.parse(a.reviewTargets).slice(0, 5)) })],
  ["a revision filed for another person's mail", (a) => ({ ...a, artifacts: a.artifacts.map((x, i) => (i === 0 ? { ...x, contactId: "c-2" } : x)) })],
]) {
  test(`${what}: the run ends before the review opens`, () => {
    const r = run(campaign(), { filing });
    assert.equal(r.outputs, null, "the run went on");
    plain(r.sentence);
    assert.match(r.sentence, /^The filed follow-up mails .* so nothing is shown for review\.$/);
    assert.equal(r.reviews.length, 0, "the review opened");
  });
}

test("the flow has no step that sends: it calls the application's reads, filing and refusal only", () => {
  const tools = new Set(Object.values(refs).filter((n) => n.component_type === "ApiNode").map((n) => n.data.tool).filter(Boolean));
  assert.deepEqual([...tools].sort(), ["artifact_materialize", "objects_read", "run_refuse"]);
});

// ---- the delivery agent accepts the bundle of one day ----

/** Runs the delivery agent's own check steps on one day's bundle, as if it were saved as its own record. */
function deliver(bundle, filed) {
  const texts = Object.fromEntries(filed.map((m, i) => [`mail-${i + 1}`, m.body]));
  const host = (tool, input) => {
    if (tool === "run_refuse") throw new RunRefused(input.sentence);
    if (tool === "objects_read") {
      const row = { [LIST_REF]: campaign().list, "day-record": bundle.draftBundle }[input.objectId];
      return JSON.parse(JSON.stringify({ objectId: input.objectId, ...row }));
    }
    assert.equal(tool, "artifact_content_read");
    return { contents: JSON.parse(input.references).map((x) => ({ artifactId: x.artifactId, representationRevisionId: x.representationRevisionId, text: texts[x.artifactId], truncated: false })) };
  };
  const given = {
    "start.confirmedRecipientsRef": bundle.confirmedRecipientsRef, "start.approvedDraftBundleRef": "day-record",
    "start.emailBodies": bundle.emailBodies, "start.callToAction": bundle.callToAction, "start.agent_run_id": "run-2",
  };
  return trace(delivery, { from: "send_inputs_wrap", stops: ["send"], given, host }).produced;
}

test("the delivery agent's own input checks accept the bundle of one day", () => {
  const r = run(campaign());
  for (const bundle of r.outputs.followUpBundles) {
    const produced = deliver(bundle, r.filed[0].members);
    assert.deepEqual(
      produced.get("resolve_send.recipients").map((x) => [x.name, x.email, x.subject]),
      PEOPLE.map((p) => [p.name, p.email, `About day ${bundle.followUpDay} for ${p.name}`]),
    );
    assert.deepEqual(produced.get("resolve_send.emailBodies").map((x) => x.artifactId), bundle.emailBodies.map((x) => x.artifactId));
  }
});

test("the delivery agent's checks refuse the mails of two days in one bundle", () => {
  const r = run(campaign());
  const [first, second] = r.outputs.followUpBundles;
  const both = {
    ...first,
    emailBodies: [...first.emailBodies, ...second.emailBodies],
    draftBundle: { ...first.draftBundle, data: { drafts: [...first.draftBundle.data.drafts, ...second.draftBundle.data.drafts] } },
  };
  assert.throws(() => deliver(both, r.filed[0].members), RunRefused);
});
