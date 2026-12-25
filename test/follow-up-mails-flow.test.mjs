// One mail for each recipient and each follow-up day, reviewed before it is
// handed on (cinatra-ai/cinatra#6837).
//
// These arms RUN the flow as the runtime wires it: they follow the control and
// data edges, render the template steps, run the extract steps' jq programs
// with the jq command line tool, take the branch the mapping names, and answer
// each call from a stand-in host. Nothing reaches a network and no mail is sent:
// the flow has no step that sends.
//
// The first mails are read by the copied steps of the delivery agent, which run
// here too; delivery-reader-copy.test.mjs holds the copy to its source. The
// stand-in for the model step writes the saved record the step's instructions
// ask for; the arms break that record in one place each.
//
// A table of first mails goes through this flow and through the delivery agent's
// own published flow: both take the same mails or neither takes any. The last
// arms run the delivery agent's check steps on the bundle of one day.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const oas = JSON.parse(readFileSync(join(here, "..", "cinatra", "oas.json"), "utf8"));
const delivery = JSON.parse(readFileSync(join(here, "fixtures", "email-delivery-agent-0.1.10.oas.json"), "utf8"));
const refs = oas.$referenced_components;

/** The host's bounds on a refusal sentence (cinatra src/lib/extension-tool-dispatch.ts). */
const SENTENCE_MAX = 400;
/** The host's bound on the members of one filing (artifact_materialize). */
const MEMBERS_MAX = 50;

// ---- the runner ----

class RunRefused extends Error {}
class HostRefused extends Error {}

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
  const valuesOfInputs = (id, ports) => Object.entries(valuesOf(id, ports));
  const next = (id, branch) => {
    const edges = flow.control_flow_connections.filter((e) => refOf(e.from_node) === id && (e.from_branch ?? undefined) === branch);
    assert.equal(edges.length, 1, `${id} has one edge for ${branch ?? "next"}`);
    return refOf(edges[0].to_node);
  };
  let id = from;
  for (let n = 0; n < 80; n += 1) {
    if (stops.includes(id)) return { produced, visited, outputs: steps[id].component_type === "EndNode" ? valuesOf(id, steps[id].outputs) : {} };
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
    else if (node.component_type === "FlowNode") {
      const child = steps[refOf(node.subflow)];
      const first = refOf(child.start_node);
      const own = Object.fromEntries(valuesOfInputs(id, child.inputs).map(([k, v]) => [`${first}.${k}`, v]));
      const inner = trace(child, { from: refOf(child.control_flow_connections.find((e) => refOf(e.from_node) === first).to_node), stops: child.nodes.map(refOf).filter((n) => child.$referenced_components[n].component_type === "EndNode"), given: own, host, model, review });
      visited.push(...inner.visited);
      for (const [k, v] of Object.entries(inner.outputs)) produced.set(`${id}.${k}`, v);
    } else if (node.component_type === "InputMessageNode") set({ [node.outputs[0].title]: review(node, inputs) });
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

/** The records as the outreach run saves them, the released text of each first mail and what the outreach agent hands in. */
function campaign(people = PEOPLE, days = [3, 7]) {
  const text = (p) => `Hello ${p.name}, first mail. ${CTA}`;
  return {
    list: { type: "@cinatra-ai/campaigns:recipients", data: { cinatra_agent_run_id: "run-1", confirmedRecipients: people } },
    first: {
      type: "@cinatra-ai/campaigns:email-draft-bundle",
      data: { cinatra_agent_run_id: "run-1", drafts: people.map((p) => ({ recipientId: p.contactId, recipientName: p.name, recipientEmail: p.email, subject: `First to ${p.name}`, body: text(p) })) },
    },
    released: people.map((p, i) => ({ artifactId: `first-${i + 1}`, representationRevisionId: `first-rev-${i + 1}`, text: text(p), truncated: false })),
    start: {
      campaignId: "campaign-1", followUpDays: days, confirmedRecipientsRef: LIST_REF, approvedDraftBundleRef: FIRST_REF, callToAction: CTA, agent_run_id: "run-1",
      emailBodies: people.map((p, i) => ({ artifactId: `first-${i + 1}`, representationRevisionId: `first-rev-${i + 1}`, contactId: p.contactId })),
      sendItems: people.map((p, i) => ({ artifactId: `first-${i + 1}`, representationRevisionId: `first-rev-${i + 1}`, used: true, usedAt: "2026-12-24T08:00:00Z" })),
    },
  };
}
const startOf = (c) => Object.fromEntries(Object.entries(c.start).map(([k, v]) => [`start.${k}`, v]));

/** The host's reads of a campaign: only the records of this run, and the released text of each mail asked for. */
function reads(c, more = {}) {
  return (tool, input) => {
    if (tool === "objects_read") {
      const row = { [LIST_REF]: c.list, [FIRST_REF]: c.first, ...more }[input.objectId];
      if (!row) throw new HostRefused(`${input.objectId} is not an object of this run`);
      return JSON.parse(JSON.stringify({ objectId: input.objectId, ...row }));
    }
    assert.equal(tool, "artifact_content_read", `the flow calls ${tool}`);
    assert.equal(input.objectType, "@cinatra-ai/email:body");
    return { contents: JSON.parse(input.references).map((x) => c.released.find((r) => r.artifactId === x.artifactId) ?? { ...x, reason: "not-found" }) };
  };
}

/** The text of the mail to `name` for `day`, as the drafting step writes it in these arms. */
const textOf = (name, day) => `Hello ${name},\n\nmore after "First to ${name}" (${day}).\n\n${CTA}`;
/** What the drafting step saves when it follows its instructions. */
const written = (inputs) => inputs.recipients.flatMap((r) => inputs.followUpDays.map((day) => ({
  recipientId: r.recipientId, recipientName: r.name, recipientEmail: r.email,
  subject: `About day ${day} for ${r.name}`, body: textOf(r.name, day), followUpDay: day,
})));

// The answers the application hands a resumed review (src/lib/artifacts/artifact-review-rejection.ts,
// packages/agents/src/declared-review-decisions.ts and packages/agents/src/execution.ts in
// cinatra-ai/cinatra). `targets` and `comment` are those of the ONE decision whose answer is sent;
// `artifacts` states the decision on each mail, in the order the review step named them.
const envelope = (decision, targets, artifacts, comment = null) =>
  JSON.stringify({ approved: true, review: { envelopeVersion: 1, decision, reviewTaskId: "t", comment, targets, ...(artifacts ? { artifacts } : {}) } });
const waive = (targets) => envelope("waived", targets, targets.map((t) => ({ ...t, decision: "waived", comment: null })));

/**
 * The answer of the reviews of several mails. `steps` says for each mail what the person did:
 * "continue"; "change" for a typed change request that led to no new revision; `{ note }` for a note
 * sent with Continue; `{ again }` for a mail that was made again at that revision and continued with.
 */
const reviewed = (steps) => (targets) => {
  assert.equal(steps.length, targets.length);
  const artifacts = targets.map((t, i) => (steps[i] === "change"
    ? { ...t, decision: "not_approved", comment: "Do not send this one" }
    : { ...t, ...(steps[i].again ? { representationRevisionId: steps[i].again } : {}), decision: "approved", comment: steps[i].note ?? null }));
  const sent = artifacts.findLast((a) => a.decision === "approved") ?? artifacts[0];
  return envelope("approved", [{ artifactId: sent.artifactId, representationRevisionId: sent.representationRevisionId }], artifacts, sent.comment);
};

/**
 * One run. `change` alters the saved mails, `record` the saved record around
 * them, `filing` the answer of the filing. The person continues with every mail
 * unless `answer` gives the review's answer. `again` holds the texts of mails
 * that were made again, by artifact and revision, and `reading` alters what the read of the
 * approved texts answers.
 * `soft` lets the run go on after a refusal, as if the host had not failed it.
 */
function run(c, { change = (mails) => mails, record = (data) => data, filing = (a) => a, answer = (t) => reviewed(t.map(() => "continue"))(t), again = {}, reading = (contents) => contents, soft = false } = {}) {
  const log = { modelCalls: [], filed: [], reviews: [], readBack: [], sentence: null, refusals: 0 };
  let saved;
  const host = (tool, input) => {
    if (tool === "run_refuse") {
      log.sentence = input.sentence;
      log.refusals += 1;
      if (soft) return { ok: true };
      throw new RunRefused(input.sentence);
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
    if (tool === "artifact_content_read" && log.reviews.length > 0) {
      assert.equal(input.objectType, "@cinatra-ai/email:body");
      const references = JSON.parse(input.references);
      assert.ok(references.length >= 1 && references.length <= 100, "the host reads 1 to 100 references");
      log.readBack.push(references);
      const texts = { ...Object.fromEntries(log.filed[0].members.map((m, i) => [`mail-${i + 1} rev-${i + 1}`, m.body])), ...again };
      return { contents: reading(references.map((x) => (Object.hasOwn(texts, `${x.artifactId} ${x.representationRevisionId}`)
        ? { ...x, text: texts[`${x.artifactId} ${x.representationRevisionId}`], truncated: false }
        : { ...x, text: null, truncated: false, reason: "revision-not-resolvable" }))) };
    }
    return reads(c, { [SAVED_REF]: saved })(tool, input);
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
    const r = trace(oas, { from: "cadence_wrap", stops: ["end"], given: startOf(c), host, model, review });
    return { ...log, visited: r.visited, outputs: r.outputs, produced: r.produced, counts: ["mailCount", "writtenCount"].map((k) => r.produced.get(`decisions.${k}`)) };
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
    assert.equal(bundle.callToAction, CTA);
  }
  assert.deepEqual(bundles.flatMap((b) => b.emailBodies.map((x) => x.artifactId)), [1, 2, 3, 4, 5, 6].map((n) => `mail-${n}`));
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

const contactsOf = (r) => r.outputs.followUpBundles.map((b) => b.emailBodies.map((x) => x.contactId));

test("only a person whose released first mail was handed to the mail connector gets follow-ups", () => {
  for (const breakIt of [
    (items) => { items[1].used = false; },
    (items) => { items[1].used = "true"; },
    (items) => { items[1].representationRevisionId = "first-rev-2-old"; },
    (items) => { delete items[1].representationRevisionId; },
    (items) => { items.splice(1, 1); },
  ]) {
    const c = campaign();
    breakIt(c.start.sendItems);
    assert.deepEqual(contactsOf(run(c)), [["c-1", "c-3"], ["c-1", "c-3"]]);
  }
});

test("a campaign none of whose first mails was handed over ends before any mail is written", () => {
  for (const sendItems of [[], null, campaign().start.sendItems.map((i) => ({ ...i, used: false }))]) {
    const c = campaign();
    c.start.sendItems = sendItems;
    const r = run(c);
    refusedBeforeReview(r, /None of the first mails/);
    assert.equal(r.modelCalls.length, 0, "the drafting step ran");
  }
});

test("the text a follow-up continues from is the released one", () => {
  const c = campaign();
  c.released[0].text += "\n\n";
  assert.equal(run(c).modelCalls[0].inputs.recipients[0].firstBody, c.released[0].text);
});

// ---- the first mails are read as the delivery agent reads them ----

/**
 * What the delivery agent's flow would mail for a campaign, or null when it refuses. Its reading ends in front of
 * the test email (cinatra-ai/cinatra#4860), which takes the same recipients and bodies as the send.
 */
function readByDelivery(c) {
  const host = (tool, input) => {
    if (tool === "run_refuse") throw new RunRefused(input.sentence);
    return reads(c)(tool, input);
  };
  try {
    const { produced } = trace(delivery, { from: "send_inputs_wrap", stops: ["test_address_gate"], given: startOf(c), host });
    const people = produced.get("resolve_send.recipients");
    return produced.get("resolve_send.emailBodies").map((b, i) => [b.contactId, people[i].name, b.recipientEmail, people[i].company, b.subject, c.released.find((r) => r.artifactId === b.artifactId).text]);
  } catch (e) {
    if (!(e instanceof RunRefused)) throw e;
    return null;
  }
}

const YES = true;
const NO = false;
const drafts = (change) => (c) => { c.first.data.drafts = c.first.data.drafts.map(change); };
const only = (change) => (d, i) => (i === 1 ? change(d) : d);
const without = (key) => (d) => { const { [key]: _, ...rest } = d; return rest; };
const rename = (from, to) => (d) => { const { [from]: value, ...rest } = d; return { ...rest, [to]: value }; };
const TYPES = [
  ["@cinatra-ai/campaigns:email-draft-bundle", YES], ["@cinatra-ai/dynamic:email-drafts-bundle", YES], ["@cinatra-ai/dynamic:approved-email-draft-bundle", YES],
  ["@cinatra-ai/campaigns:email-followup-bundle", NO], ["@cinatra-ai/campaigns:recipients", NO], ["", NO],
];
const KEYS = [["drafts", YES], ["confirmedRecipients", YES], ["draftedEmails", NO], ["recipients", NO], ["sequence", NO], ["followups", NO]];
/** The first `n` of `total` people are mailed; the others are in the list or in the bundle without an address. */
const mailed = (total, n) => { const c = campaign(peopleOf(total), [3]); c.start.emailBodies.length = n; c.start.sendItems.length = n; return c; };
const listOf = (total) => () => { const c = mailed(total, 1); c.first.data.drafts.length = 1; return c; };
const bundleOf = (total) => () => {
  const c = mailed(total, 1);
  c.first.data.drafts = c.first.data.drafts.map((d, i) => (i === 0 ? d : { ...d, recipientEmail: "" }));
  c.list.data.confirmedRecipients = c.list.data.confirmedRecipients.slice(0, 1);
  return c;
};
/** What each row is, whether its first mails are taken, and what it changes (or the campaign it is). */
const TABLE = [
  ...TYPES.flatMap(([type, a]) => KEYS.map(([key, b]) => [`a bundle of the type ${type || "(none)"} with its mails in ${key}`, a && b, (c) => {
    const { drafts: mails, ...rest } = c.first.data;
    c.first = { type, data: { ...rest, [key]: mails } };
  }])),
  ["contactId instead of recipientId", YES, drafts(rename("recipientId", "contactId"))],
  ["email instead of recipientEmail", YES, drafts(rename("recipientEmail", "email"))],
  ["bodyHtml instead of body", YES, drafts(rename("body", "bodyHtml"))],
  ["bodyHtml beside body", YES, drafts((d) => ({ ...d, bodyHtml: "other" }))],
  ["the address from the list", YES, drafts(without("recipientEmail"))],
  ["the name from the list", YES, drafts(without("recipientName"))],
  ["a mail without a contact", NO, drafts(only(without("recipientId")))],
  ["a mail without a subject", NO, drafts(only(without("subject")))],
  ["two saved mails for one contact", NO, (c) => { c.first.data.drafts.push({ ...c.first.data.drafts[1] }); }],
  ["a saved mail without a released one", NO, (c) => { c.start.emailBodies.pop(); }],
  ["a released mail nobody saved", NO, (c) => { c.first.data.drafts.pop(); }],
  ["one filed text released twice", NO, (c) => { c.start.emailBodies[1].artifactId = "first-1"; }],
  ["one contact on two released mails", NO, (c) => { c.start.emailBodies[1].contactId = "c-1"; }],
  ["a released mail without a revision", NO, (c) => { delete c.start.emailBodies[1].representationRevisionId; }],
  ["released mails without contacts, in the order of the bundle", YES, (c) => { c.start.emailBodies.forEach((b) => { delete b.contactId; }); }],
  ["no released mail", NO, (c) => { c.start.emailBodies = []; }],
  ["no recipient list", NO, (c) => { c.start.confirmedRecipientsRef = " "; }],
  ["no bundle", NO, (c) => { c.start.approvedDraftBundleRef = ""; }],
  ["another record as the recipient list", NO, (c) => { c.list.type = "other"; }],
  ["no call to action", NO, (c) => { c.start.callToAction = " "; }],
  ["a first mail without the call to action", NO, (c) => { c.start.callToAction = "Another one."; }],
  // The three inputs of the last review, and the text a release can differ in.
  ["a campaign id the records do not name (stated limit: neither agent reads it)", YES, (c) => { c.start.campaignId = "campaign-2"; c.list.data.campaignId = "campaign-1"; c.first.data.campaignId = "campaign-1"; }],
  ["a saved text that is not the released one", NO, drafts(only((d) => ({ ...d, body: `Changed later. ${CTA}` })))],
  ["a saved text with other white space at its end", YES, drafts(only((d) => ({ ...d, body: `${d.body}\n ` })))],
  ["a released text that was read at another revision", NO, (c) => { c.released[1].representationRevisionId = "first-rev-2b"; }],
  ["a released text that cannot be read", NO, (c) => { c.released.splice(1, 1); }],
  ["a released text over the size the host reads", NO, (c) => { c.released[1].truncated = true; }],
  // Each number the delivery agent's reader compares with, at and over it.
  ["50 people in the list, one of them mailed", YES, listOf(50)],
  ["51 people in the list, one of them mailed", NO, listOf(51)],
  ["50 mails in the bundle, one of them mailed", YES, bundleOf(50)],
  ["51 mails in the bundle, one of them mailed", NO, bundleOf(51)],
  ["50 released mails", YES, () => mailed(50, 50)],
  ["51 released mails", NO, (c) => { c.start.emailBodies = Array.from({ length: 51 }, (_, i) => ({ ...c.start.emailBodies[0], artifactId: `x-${i}`, contactId: `x-${i}` })); }],
];

for (const [what, taken, change] of TABLE) {
  test(`the delivery agent and this agent ${taken ? "both take" : "both refuse"} ${what}`, () => {
    const usual = campaign(PEOPLE, [3]);
    const c = change(usual) ?? usual;
    const byDelivery = readByDelivery(c);
    const r = run(c);
    const here = r.modelCalls.length === 0 ? null : r.modelCalls[0].inputs.recipients.map((x) => [x.recipientId, x.name, x.email, x.company, x.firstSubject, x.firstBody]);
    assert.equal(byDelivery !== null, taken, "the delivery agent");
    assert.deepEqual(here, byDelivery, "this agent");
    if (taken) assert.notEqual(r.outputs, null);
    else refusedBeforeReview(r, /./);
  });
}

test("the table has a row at and a row over every number the delivery agent's reader compares with", () => {
  // The numbers in its check programs, the bounds of white space characters left out.
  const programs = ["send_inputs", "send_list", "send_join", "resolve_send"].map((id) => delivery.$referenced_components[id].output_values.verdict.replace(/def isws: [^;]*;/, ""));
  const limits = programs.map((p) => (p.match(/ > ([1-9]\d*)/g) ?? []).map((x) => Number(x.slice(3))));
  // Released mails; then the list, the bundle, the released mails again, and the mails with an address,
  // which are never more than the bundle holds.
  assert.deepEqual(limits, [[50], [], [50, 50, 50, 50], []]);
});

test("a record of a run this run does not descend from is not read, and nothing is written", () => {
  for (const key of ["confirmedRecipientsRef", "approvedDraftBundleRef"]) {
    const c = campaign();
    c.start[key] = "00000000-0000-4000-8000-000000000000";
    assert.throws(() => run(c), HostRefused);
  }
});

test("a refusal of the reader that does not end the run still reaches no drafting step", () => {
  const c = campaign();
  c.list.type = "other";
  const r = run(c, { soft: true });
  assert.equal(r.modelCalls.length, 0);
  assert.equal(r.refusals, 2);
  assert.match(r.sentence, /could not be read, so no follow-up mail is written/);
  assert.deepEqual(r.outputs, { followUpBundles: [] });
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
  for (const [people, days] of [[25, [3, 7]], [16, [3, 7, 14]], [50, [3]]]) {
    assert.equal(run(campaign(peopleOf(people), days)).filed[0].members.length, people * days.length);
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
  for (const id of ["decisions", "read_approved", "hand_on"]) assert.equal(reach("review_mails").has(id), false, "a road goes round the review");
  assert.equal(reach("none").has("hand_on"), true);
});

const ONE = () => campaign(PEOPLE.slice(0, 1), [3]);
const TWO = () => campaign(PEOPLE.slice(0, 2), [3]);
const handedOn = (r) => r.outputs.followUpBundles.flatMap((b) => b.emailBodies.map((x) => [x.artifactId, x.representationRevisionId]));
const filedAt = (...numbers) => numbers.map((n) => [`mail-${n}`, `rev-${n}`]);
function nothingHandedOn(r, words, what) {
  assert.equal(r.outputs, null, `${what}: the run handed something on`);
  plain(r.sentence);
  assert.match(r.sentence, words, what);
}

test("an answer that is no approval, or does not decide each filed mail once, hands nothing on", () => {
  const all = (t) => JSON.parse(reviewed(t.map(() => "continue"))(t));
  const changed = (change) => (t) => { const a = all(t); change(a.review.artifacts, a); return JSON.stringify(a); };
  const EACH = /did not answer with one decision on each follow-up mail/;
  for (const [what, answer, words] of [
    ["an answer that is no approval", (t) => JSON.stringify({ review: all(t).review }), /was not approved/],
    ["no answer", () => "", /was not approved/],
    ["a plain word", () => "yes", /was not approved/],
    ["approved without a review", () => JSON.stringify({ approved: true }), /was not approved/],
    ["an answer without the decision on each mail", (t) => envelope("approved", t), EACH],
    ["a mail that is not named", changed((x) => x.pop()), EACH],
    ["a mail that is named twice", changed((x) => x.push(x[0])), EACH],
    ["a mail that is named twice instead of another", changed((x) => { x[5] = x[0]; }), EACH],
    ["a mail of another run", changed((x) => { x[5].artifactId = "mail-9"; }), EACH],
    ["a mail without a revision", changed((x) => { x[5].representationRevisionId = " "; }), EACH],
    ["a decision this flow does not know", changed((x) => { x[5].decision = "later"; }), EACH],
    ["a mail without a decision", changed((x) => { delete x[5].decision; }), EACH],
  ]) {
    const r = run(campaign(), { answer });
    nothingHandedOn(r, words, what);
    assert.equal(r.readBack.length, 0, `${what}: a text was read`);
  }
});

test("several mails a person continued with are all handed on, at the filed revisions", () => {
  const r = run(campaign(), { answer: reviewed(Array(6).fill("continue")) });
  assert.equal(r.sentence, null);
  assert.deepEqual(handedOn(r), filedAt(1, 2, 3, 4, 5, 6));
  assert.deepEqual(r.counts, [6, 6]);
  assert.deepEqual(handedOn(run(ONE(), { answer: reviewed(["continue"]) })), filedAt(1));
});

test("a mail that was not approved is handed on nowhere, wherever it stands", () => {
  for (const out of [1, 2, 3, 4, 5, 6]) {
    const r = run(campaign(), { answer: reviewed([1, 2, 3, 4, 5, 6].map((n) => (n === out ? "change" : "continue"))) });
    const kept = [1, 2, 3, 4, 5, 6].filter((n) => n !== out);
    assert.equal(r.sentence, null);
    assert.deepEqual(handedOn(r), filedAt(...kept));
    assert.deepEqual(r.readBack[0].map((x) => x.artifactId), kept.map((n) => `mail-${n}`), "another text was read");
    const drafts = r.outputs.followUpBundles.flatMap((b) => b.draftBundle.data.drafts.map((d) => [b.followUpDay, d.contactId, d.recipientName, d.recipientEmail, d.subject, d.followUpDay]));
    assert.deepEqual(drafts, kept.map((n) => {
      const [p, day] = [PEOPLE[(n - 1) % 3], n <= 3 ? 3 : 7];
      return [day, p.contactId, p.name, p.email, `About day ${day} for ${p.name}`, day];
    }));
    assert.deepEqual(r.counts, [5, 6]);
  }
});

test("the order in which the answer names the mails does not matter", () => {
  const answer = (t) => {
    const a = JSON.parse(reviewed(["continue", "change", "continue", "continue", "continue", "change"])(t));
    a.review.artifacts.reverse();
    return JSON.stringify(a);
  };
  assert.deepEqual(handedOn(run(campaign(), { answer })), filedAt(1, 3, 4, 5));
});

test("a day with no approved mail gets no bundle", () => {
  const r = run(campaign(), { answer: reviewed(["continue", "change", "continue", "change", "change", "change"]) });
  assert.deepEqual(r.outputs.followUpBundles.map((b) => b.followUpDay), [3]);
  assert.deepEqual(handedOn(r), filedAt(1, 3));
});

test("no approved mail: the run ends with the plain closing sentence and hands nothing on", () => {
  const r = run(campaign(), { answer: reviewed(Array(6).fill("change")) });
  assert.equal(r.refusals, 0);
  assert.deepEqual(r.outputs, { followUpBundles: [] });
  assert.deepEqual(r.counts, [0, 6]);
  assert.equal(r.visited.at(-1), "followup_summary");
  assert.equal(r.readBack.length, 0, "a text was read");
});

test("a mail that was made again is handed on at the approved revision, with that revision's text", () => {
  const text = `Hello Ben, shorter now. ${CTA}`;
  const r = run(TWO(), { answer: reviewed(["continue", { again: "rev-2b", note: "Better" }]), again: { "mail-2 rev-2b": text } });
  assert.deepEqual(handedOn(r), [["mail-1", "rev-1"], ["mail-2", "rev-2b"]]);
  const [first, second] = r.outputs.followUpBundles[0].draftBundle.data.drafts;
  assert.equal(first.body, r.filed[0].members[0].body);
  assert.equal(second.body, text);
  assert.equal(second.recipientEmail, PEOPLE[1].email);
  // The delivery agent compares the text of the bundle with the text of the revision.
  assert.deepEqual(deliver(r.outputs.followUpBundles[0], { people: PEOPLE.slice(0, 2), days: [3], again: { "mail-2 rev-2b": text } }).map((x) => x[5]), [textOf(PEOPLE[0].name, 3), text]);
});

test("a note sent with Continue changes nothing: the mail is approved", () => {
  const r = run(TWO(), { answer: reviewed([{ note: "Fine as it is" }, { note: "Good" }]) });
  assert.deepEqual(handedOn(r), filedAt(1, 2));
});

test("a waived review hands on every mail", () => {
  assert.deepEqual(handedOn(run(campaign(), { answer: waive })), filedAt(1, 2, 3, 4, 5, 6));
});

test("an approved text that cannot be handed on ends the run with a plain sentence", () => {
  const one = (change) => (contents) => contents.map((x, i) => (i === 1 ? { ...x, ...change } : x));
  const UNREAD = /^The approved text of the follow-up mail for Ben O'Hill on day 3 could not be read, so nothing is handed on\.$/;
  for (const [what, more, words] of [
    ["a text that is not there", { reading: one({ text: null, reason: "not-found" }) }, UNREAD],
    ["a text that was cut", { reading: one({ truncated: true }) }, UNREAD],
    ["a text of another revision", { reading: one({ representationRevisionId: "rev-2c" }) }, UNREAD],
    ["a text of another mail", { reading: one({ artifactId: "mail-1" }) }, UNREAD],
    ["a shorter answer", { reading: (contents) => contents.slice(0, 1) }, UNREAD],
    ["a remade mail without the call to action", { answer: reviewed(["continue", { again: "rev-2b" }]), again: { "mail-2 rev-2b": "Hello Ben." } }, /for Ben O'Hill on day 3 does not carry the call to action/],
    ["a remade mail without a text", { answer: reviewed(["continue", { again: "rev-2b" }]), again: { "mail-2 rev-2b": " \n" } }, /for Ben O'Hill on day 3 has no text/],
    ["a remade mail with the text of the mail before it", { answer: reviewed(["continue", { again: "rev-2b" }]), again: { "mail-2 rev-2b": textOf(PEOPLE[0].name, 3) } }, /for Ben O'Hill on day 3 has the same text as another mail/],
    ["a remade mail with the text of the mail after it, but for white space", { answer: reviewed([{ again: "rev-1b" }, "continue"]), again: { "mail-1 rev-1b": `${textOf(PEOPLE[1].name, 3)}\n ` } }, /for Ben O'Hill on day 3 has the same text as another mail/],
    ["two remade mails with one text", { answer: reviewed([{ again: "rev-1b" }, { again: "rev-2b" }]), again: { "mail-1 rev-1b": `Same. ${CTA}`, "mail-2 rev-2b": `Same. ${CTA}` } }, /for Ben O'Hill on day 3 has the same text as another mail/],
  ]) nothingHandedOn(run(TWO(), more), words, what);
});

test("a text that only a mail left out also has is no text twice", () => {
  const r = run(TWO(), { answer: reviewed(["change", { again: "rev-2b" }]), again: { "mail-2 rev-2b": textOf(PEOPLE[0].name, 3) } });
  assert.deepEqual(handedOn(r), [["mail-2", "rev-2b"]]);
});

test("each check of the written mails holds again for the mails that are handed on", () => {
  const good = JSON.parse(run(campaign()).produced.get("hand_on_wrap.output"));
  const at = (change) => (x) => { change(x.mails[1], x); };
  assert.equal(extract(refs.hand_on, JSON.stringify(good)).verdict, "ok");
  for (const [what, change, words] of [
    ["an unknown recipient", at((m) => { m.recipientId = m.contactId = "c-9"; }), /for a recipient who was not handed in/],
    ["two ids of the recipient", at((m) => { m.recipientId = "c-1"; }), /for a recipient who was not handed in/],
    ["another address", at((m) => { m.recipientEmail = "eve@example.com"; }), /names another person or address/],
    ["no address", at((m, x) => { m.recipientEmail = x.recipients[1].email = " "; }), /names another person or address/],
    ["another name", at((m) => { m.recipientName = "Eve"; }), /names another person or address/],
    ["a day that was not entered", at((m) => { m.followUpDay = 5; }), /for a day that was not entered/],
    ["a second mail for a recipient and day", at((m) => { m.followUpDay = 7; }), /more than one approved follow-up mail for Ben O'Hill on day 7,/],
    ["no subject", at((m) => { m.subject = " "; }), /for Ben O'Hill on day 3 has no subject/],
    ["no recipients to check against", (x) => { x.recipients = null; }, /could not be read/],
    ["no days to check against", (x) => { x.days = null; }, /could not be read/],
  ]) {
    const x = structuredClone(good);
    change(x);
    const answer = extract(refs.hand_on, JSON.stringify(x));
    assert.equal(answer.verdict, "refused", what);
    assert.deepEqual(answer.followUpBundles, [], what);
    plain(answer.sentence);
    assert.match(answer.sentence, words, what);
  }
});

test("nothing after the decisions carries or names a mail that was not approved, or a text that was made again", () => {
  const again = { "mail-3 rev-3b": `Hello Cy, shorter now. ${CTA}` };
  for (const [steps, hidden] of [
    [["continue", "change", { again: "rev-3b" }, "change", "continue", "continue"], [2, 4]],
    [Array(6).fill("change"), [1, 2, 3, 4, 5, 6]],
  ]) {
    const r = run(campaign(), { answer: reviewed(steps), again });
    assert.equal(r.sentence, null);
    const person = (n) => PEOPLE[(n - 1) % 3].name;
    const day = (n) => (n <= 3 ? 3 : 7);
    const forbidden = [
      SAVED_REF, "rev-3\"", JSON.stringify(textOf(person(3), 3)).slice(1, -1),
      ...hidden.flatMap((n) => [`mail-${n}"`, `rev-${n}"`, JSON.stringify(textOf(person(n), day(n))).slice(1, -1), JSON.stringify(`About day ${day(n)} for ${person(n)}`)]),
    ];
    const later = [...r.produced].filter(([key]) => /^(decisions|read_approved|hand_on_wrap|hand_on)\./.test(key));
    assert.ok(later.length >= 6);
    for (const [key, value] of [...later, ["the end of the run", r.outputs]]) {
      // A template step hands its values on as JSON text; read it back, so each value is written one way.
      const text = JSON.stringify(key === "hand_on_wrap.output" ? JSON.parse(value) : value);
      for (const word of forbidden) assert.equal(text.includes(word), false, `${key} holds ${word}`);
    }
  }
  assert.deepEqual(refs.end.outputs.map((o) => o.title), ["followUpBundles"]);
  const into = (id) => oas.data_flow_connections.filter((e) => refOf(e.destination_node) === id).map((e) => `${refOf(e.source_node)}.${e.source_output}`);
  assert.deepEqual(into("end"), ["hand_on.followUpBundles"]);
  assert.deepEqual(into("followup_summary"), ["decisions.mailCount", "decisions.writtenCount"]);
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
  assert.deepEqual([...tools].sort(), ["artifact_content_read", "artifact_materialize", "objects_read", "run_refuse"]);
});

// ---- the delivery agent accepts the bundle of one day ----

/**
 * Runs the delivery agent's own check steps on one day's bundle, as if it were saved as its own record.
 * The released mails are what the application holds for this run, worked out from the people and the
 * days of the arm and never from the bundle: mail n at revision n, for the people of the first day and
 * then of the next one. `again` holds the mails that were made again, as `run` takes them.
 */
function deliver(bundle, { people = PEOPLE, days = [3, 7], again = {} } = {}) {
  const released = days.flatMap((day) => people.map((p) => textOf(p.name, day)))
    .map((text, i) => ({ artifactId: `mail-${i + 1}`, representationRevisionId: `rev-${i + 1}`, text, truncated: false }));
  for (const [key, text] of Object.entries(again)) {
    const [artifactId, representationRevisionId] = key.split(" ");
    Object.assign(released.find((r) => r.artifactId === artifactId), { representationRevisionId, text });
  }
  return readByDelivery({
    list: campaign().list, first: bundle.draftBundle, released,
    start: { confirmedRecipientsRef: bundle.confirmedRecipientsRef, approvedDraftBundleRef: FIRST_REF, emailBodies: bundle.emailBodies, callToAction: bundle.callToAction, agent_run_id: "run-2" },
  });
}
/** What the delivery agent would mail to `people` on `day`. */
const mailsOf = (people, day) => people.map((p) => [p.contactId, p.name, p.email, p.company, `About day ${day} for ${p.name}`, textOf(p.name, day)]);

test("the delivery agent's own input checks accept the bundle of one day, and refuse two days in one bundle", () => {
  const [first, second] = run(campaign()).outputs.followUpBundles;
  assert.deepEqual(deliver(first), mailsOf(PEOPLE, 3));
  assert.deepEqual(deliver(second), mailsOf(PEOPLE, 7));
  const both = {
    ...first,
    emailBodies: [...first.emailBodies, ...second.emailBodies],
    draftBundle: { ...first.draftBundle, data: { drafts: [...first.draftBundle.data.drafts, ...second.draftBundle.data.drafts] } },
  };
  assert.equal(deliver(both), null);
});

test("the delivery agent refuses a bundle whose artifacts and revisions are paired wrongly", () => {
  const swap = (key) => {
    const bundle = structuredClone(run(campaign()).outputs.followUpBundles[0]);
    const [a, b] = bundle.emailBodies;
    [a[key], b[key]] = [b[key], a[key]];
    return bundle;
  };
  for (const key of ["artifactId", "representationRevisionId", "contactId"]) assert.equal(deliver(swap(key)), null, key);
});

test("the delivery agent's own input checks accept a bundle that leaves out a mail that was not approved", () => {
  const r = run(campaign(), { answer: reviewed(["continue", "change", "continue", "continue", "continue", "continue"]) });
  assert.deepEqual(deliver(r.outputs.followUpBundles[0]), mailsOf([PEOPLE[0], PEOPLE[2]], 3));
  assert.deepEqual(deliver(r.outputs.followUpBundles[1]), mailsOf(PEOPLE, 7));
});
