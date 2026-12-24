// One mail for each recipient and each follow-up day, reviewed before it is
// handed on (cinatra-ai/cinatra#6837).
//
// These arms RUN the flow as the runtime wires it: they follow the control and
// data edges, render the template steps, run the extract steps' jq programs
// with the jq command line tool, take the branch the mapping names, and answer
// each call from a stand-in host. Nothing reaches a network and no mail is sent:
// the flow has no step that sends.
//
// This version refuses every run at its plan step, because the step that reads
// the first mails comes with the next version; the first arms hold that. The
// other arms start at the drafting step with a stand-in for what the plan hands
// on, and run to the end. The stand-in for the model step writes the saved
// record the step's instructions ask for; the arms break that record in one
// place each.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const oas = JSON.parse(readFileSync(join(here, "..", "cinatra", "oas.json"), "utf8"));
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
const SAVED_REF = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
const PEOPLE = [
  { contactId: "c-1", name: "Ada Lovelace", email: "ada@example.com", company: "Example One" },
  { contactId: "c-2", name: "Ben O'Hill", email: "ben@example.com", company: "Example Two" },
  { contactId: "c-3", name: "Cy `Quote` <Ray>", email: "cy@example.com", company: "Example Three" },
];
const peopleOf = (n) => Array.from({ length: n }, (_, i) => ({ contactId: `c-${i + 1}`, name: `Person ${i + 1}`, email: `p${i + 1}@example.com`, company: "Example" }));

/** What the plan step hands on for a campaign, and the days and ids of the run. */
function campaign(people = PEOPLE, days = [3, 7]) {
  return {
    "plan.recipients": people.map((p) => ({ recipientId: p.contactId, name: p.name, email: p.email, company: p.company, firstSubject: `First to ${p.name}`, firstBody: `Hello ${p.name}, first mail. ${CTA}` })),
    "plan.callToAction": CTA,
    "plan.listRef": LIST_REF,
    "cadence_days.days": days,
    "start.campaignId": "campaign-1",
    "start.agent_run_id": "run-1",
  };
}

/** What the drafting step saves when it follows its instructions. */
const written = (inputs) => inputs.recipients.flatMap((r) => inputs.followUpDays.map((day) => ({
  recipientId: r.recipientId, recipientName: r.name, recipientEmail: r.email,
  subject: `About day ${day} for ${r.name}`, body: `Hello ${r.name},\n\nmore after "${r.firstSubject}" (${day}).\n\n${CTA}`, followUpDay: day,
})));

// The answers core main hands a resumed review. A person's Continue: the approve envelope of
// src/lib/artifacts/artifact-review-rejection.ts, whose targets are the ONE mail of the decided
// review. A waived review: the envelope of packages/agents/src/execution.ts, which names every mail.
// There is no answer for a decline.
const envelope = (decision, targets, comment = null) => JSON.stringify({ approved: true, review: { envelopeVersion: 1, decision, reviewTaskId: "t", comment, targets } });
const approve = (targets, comment) => envelope("approved", targets, comment);
const waive = (targets) => envelope("waived", targets);

/**
 * The answer of the reviews of several mails, one after the other. `steps` says for each mail what the
 * person does: "continue", or "change" for a typed change request. Core resumes the run once, when
 * all are decided, with the newest approval; a change request on a mail after the first writes no
 * answer of its own and nothing is written again, so the approval of an earlier mail is carried
 * (carryDeclaredReviewDecision in packages/agents/src/lifecycle-repair-store.ts).
 */
const reviewed = (steps) => (targets) => {
  assert.equal(steps.length, targets.length);
  assert.equal(steps[0], "continue", "a change request on the first mail leaves its review open");
  return approve([targets[steps.lastIndexOf("continue")]]);
};

/**
 * One run from the drafting step on. `change` alters the saved mails, `record` the saved record around
 * them, `filing` the answer of the filing. The review is waived, the one
 * answer that approves several mails, unless `answer` gives the review's answer.
 */
function run(c, { change = (mails) => mails, record = (data) => data, filing = (a) => a, answer = waive } = {}) {
  const log = { modelCalls: [], filed: [], reviews: [], sentence: null };
  let saved;
  const host = (tool, input) => {
    if (tool === "run_refuse") {
      log.sentence = input.sentence;
      throw new RunRefused(input.sentence);
    }
    if (tool === "objects_read") {
      assert.equal(input.objectId, SAVED_REF, "the run reads its own saved mails only");
      return JSON.parse(JSON.stringify({ objectId: input.objectId, ...saved }));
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
    return answer(targets);
  };
  try {
    const r = trace(oas, { from: "followup", stops: ["end"], given: c, host, model, review });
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

// ---- this version refuses every run before anything is read or written ----

/** One run from the start of the flow: the calls it makes, the steps it passes and the sentence it ends with. */
function fromStart(start) {
  const calls = [];
  const refuse = (what) => () => { throw new Error(`the run reached ${what}`); };
  const given = Object.fromEntries(Object.entries(start).map(([k, v]) => [`start.${k}`, v]));
  const host = (tool, input) => { calls.push([tool, input.sentence]); return { ok: true }; };
  const r = trace(oas, { from: "cadence_wrap", stops: ["end"], given, host, model: refuse("the drafting step"), review: refuse("the review") });
  return { calls, visited: r.visited, outputs: r.outputs };
}

test("every run with valid days ends at the plan with one plain sentence, before anything is read, written or shown", () => {
  for (const followUpDays of [[3, 7], ["7", "3"], [1], [30, 30]]) {
    const r = fromStart({ campaignId: "campaign-1", followUpDays, agent_run_id: "run-1" });
    assert.deepEqual(r.calls.map(([tool]) => tool), ["run_refuse"]);
    plain(r.calls[0][1]);
    assert.match(r.calls[0][1], /does not write follow-up mails.*comes with the next version\. Nothing was written\.$/);
    // Also when the host does not fail the run at the refusal, nothing follows but the end.
    assert.deepEqual(r.visited, ["cadence_wrap", "cadence_days", "cadence_branch", "plan", "plan_branch", "plan_refuse", "plan_refused"]);
    assert.deepEqual(r.outputs, { followUpBundles: [], followupBundleRef: "" });
  }
});

test("wrong days end the run with the sentence of the days, before the plan", () => {
  const r = fromStart({ campaignId: "campaign-1", followUpDays: [31], agent_run_id: "run-1" });
  assert.equal(r.visited.includes("plan"), false);
  assert.doesNotMatch(r.calls[0][1], /next version/);
});

test("the plan refuses whatever it is given, hands nothing on, and is the only road to the drafting step", () => {
  for (const text of ["{}", "null", JSON.stringify({ verdict: "ok", recipients: PEOPLE, callToAction: CTA, listRef: LIST_REF })]) {
    const { verdict, sentence, ...rest } = extract(refs.plan, text);
    assert.equal(verdict, "refused");
    plain(sentence);
    assert.deepEqual(rest, { recipients: [], callToAction: "", listRef: "" });
  }
  const into = oas.control_flow_connections.filter((e) => refOf(e.to_node) === "followup");
  assert.deepEqual(into.map((e) => [refOf(e.from_node), e.from_branch]), [["plan_branch", "ok"]]);
  assert.deepEqual(refs.plan_branch.mapping, { ok: "ok" });
});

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
    assert.equal(bundle.callToAction, CTA);
  }
  assert.deepEqual(bundles.flatMap((b) => b.emailBodies.map((x) => x.artifactId)), [1, 2, 3, 4, 5, 6].map((n) => `mail-${n}`));
  assert.equal(r.outputs.followupBundleRef, SAVED_REF);
});

test("the drafting step gets each recipient of the plan with the first mail that person received, the days and the call to action", () => {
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

test("50 mails are filed in one call", () => {
  assert.equal(run(campaign(peopleOf(25))).filed[0].members.length, 50);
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
    ["an answer that is no approval", (t) => JSON.stringify({ review: JSON.parse(approve(t)).review }), /was not approved/],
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

const ONE = () => campaign(PEOPLE.slice(0, 1), [3]);
const TWO = () => campaign(PEOPLE.slice(0, 2), [3]);
const handedOn = (r) => r.outputs.followUpBundles.flatMap((b) => b.emailBodies.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId })));
function nothingHandedOn(r, words, what) {
  assert.equal(r.outputs, null, `${what}: the run handed something on`);
  plain(r.sentence);
  assert.match(r.sentence, words, what);
}

test("one mail that a person approved is handed on, at the approved revision", () => {
  const r = run(ONE(), { answer: reviewed(["continue"]) });
  assert.equal(r.sentence, null);
  assert.deepEqual(handedOn(r), [{ artifactId: "mail-1", representationRevisionId: "rev-1" }]);
});

test("a change asked for on the second of two mails: the answer approves the first mail only, and the run refuses", () => {
  nothingHandedOn(run(TWO(), { answer: reviewed(["continue", "change"]) }), /approval of 1 of 2 follow-up mails only/, "a change on mail 2");
});

test("several mails reviewed by a person are refused: the answer never proves more than one of them", () => {
  for (const steps of [["continue", "continue"], ["continue", "change", "continue"], ["continue", "continue", "change"]]) {
    const r = run(campaign(PEOPLE.slice(0, steps.length), [3]), { answer: reviewed(steps) });
    nothingHandedOn(r, new RegExp(`approval of 1 of ${steps.length} follow-up mails only`), steps.join(", "));
  }
});

test("an approval with typed words is refused, also for one mail: the run cannot tell a remark from a change request", () => {
  nothingHandedOn(run(ONE(), { answer: (t) => approve(t, "make this shorter") }), /came with typed words/, "a note");
  nothingHandedOn(run(TWO(), { answer: (t) => approve(t, "make this shorter") }), /came with typed words/, "a note on all");
  for (const blank of ["", " \n "]) assert.equal(run(ONE(), { answer: (t) => approve(t, blank) }).sentence, null, "a blank note is no words");
});

test("a waived review, and one approval that names every mail, hand on exactly the filed revisions", () => {
  for (const answer of [waive, (t) => approve(t)]) {
    const r = run(campaign(), { answer });
    assert.deepEqual(handedOn(r), [1, 2, 3, 4, 5, 6].map((n) => ({ artifactId: `mail-${n}`, representationRevisionId: `rev-${n}` })));
  }
});

test("mails that a policy takes out of the review are not proven, so the run refuses", () => {
  nothingHandedOn(run(campaign(), { answer: (t) => approve(t.slice(0, 5)) }), /approval of 5 of 6 follow-up mails only/, "one mail left out");
  nothingHandedOn(run(TWO(), { answer: (t) => approve([t[0], t[0]]) }), /approval of 1 of 2 follow-up mails only/, "one mail named twice");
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
