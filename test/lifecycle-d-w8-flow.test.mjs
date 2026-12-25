// W8 (cinatra#3096) items 8, 10 and 19 on the email follow-up agent.
//
// (8) The campaign is a visible pick: the start form shows it and asks for it,
// since no flow supplies it. It is never hidden and never defaulted away.
//
// (10) The review of the follow-up mails is a step of the run
// (cinatra-ai/cinatra#6837): the run waits for it, and the manifest says so.
//
// (19) A run that ends closes with a plain sentence - how many follow-ups were
// written and how many are handed on - never with the raw values the run hands
// on. A run that wrote none ends with the refusal of a check, which names the
// reason.
//
// The last two arms re-state the runtime loader's two mount rules over this
// flow, as cinatra-ai/email-outreach-agent holds them in its own suite: (A)
// every input a step requires has a source on every path that reaches it, and
// (B) an OutputMessageNode declares only inputs its template reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const refs = oas.$referenced_components;
const start = refs.start;
const nodesOfType = (type) => Object.values(refs).filter((n) => n.component_type === type);
const controlEdges = (oas.control_flow_connections ?? []).map((e) => ({
  from: e.from_node.$component_ref,
  to: e.to_node.$component_ref,
}));
const hasEdge = (from, to) => controlEdges.some((e) => e.from === from && e.to === to);
const dataEdges = (oas.data_flow_connections ?? []).map((e) => [
  e.source_node.$component_ref + "." + e.source_output,
  e.destination_node.$component_ref + "." + e.destination_input,
]);
const countDataEdges = (from, to) => dataEdges.filter(([f, t]) => f === from && t === to).length;
const outsideComment = (message) => String(message ?? "").replace(/\{#[\s\S]*?#\}/g, "");

const REVIEW_SENTENCE =
  "The person reviews each mail in a step of the run, and the run waits for that review.";

test("(8) the campaign is a visible pick: shown, required and never defaulted away", () => {
  const meta = start.metadata.cinatra;
  assert.ok((meta.required ?? []).includes("campaignId"), "the campaign is no longer asked for");
  assert.ok(!(meta.hidden ?? []).includes("campaignId"), "the campaign is hidden from the start form");
  const field = start.inputs.find((i) => i.title === "campaignId");
  assert.ok(field, "the start form has no campaign field");
  assert.equal(Object.hasOwn(field, "default"), false, "the campaign field is defaulted away");
  const flowLevel = oas.inputs.find((i) => i.title === "campaignId");
  assert.ok(flowLevel, "the flow has no campaign input");
  assert.equal(Object.hasOwn(flowLevel, "default"), false, "the flow's campaign input is defaulted away");
  assert.deepEqual(meta.hidden, [
    "agent_run_id", "confirmedRecipientsRef", "approvedDraftBundleRef", "emailBodies", "sendItems", "callToAction",
  ], "what the calling agent hands in is not kept off the start form");
  for (const title of meta.hidden) {
    const own = start.inputs.find((i) => i.title === title);
    assert.ok(own && Object.hasOwn(own, "default"), `${title} is hidden and has no default`);
  }
});

test("(10) the review of the mails is a step of the run and the manifest says so", () => {
  assert.deepEqual(nodesOfType("InputMessageNode").map((n) => n.id), ["review_mails"]);
  assert.deepEqual(oas.metadata?.cinatra?.hitlScreens ?? [], [], "the flow names a review screen of its own");
  assert.equal(pkg.cinatra.hasApprovalGates, true);
  assert.equal(oas.metadata.cinatra.type, "flow", "a flow with a pause is of the type flow");
  assert.deepEqual(pkg.cinatra.produces, [
    { extension: "@cinatra-ai/email-artifacts", objectTypeId: "@cinatra-ai/email:body" },
  ]);
  assert.ok(String(pkg.description ?? "").includes(REVIEW_SENTENCE), "the manifest says nothing of the review");
});

test("(19) the run ends in plain language, never in the envelope", () => {
  const summary = refs.followup_summary;
  assert.equal(summary.component_type, "OutputMessageNode");
  assert.ok(hasEdge("hand_on_branch", "followup_summary"), "the run's last step does not pass the closing statement");
  assert.ok(hasEdge("followup_summary", "end"), "the closing statement does not lead to the end");
  assert.ok(!hasEdge("hand_on_branch", "end"), "the run jumps straight to its end");
  assert.equal(
    summary.message,
    "{% if mailCount == 0 %}No follow-up mail was approved, so nothing is handed on." +
      "{% elif writtenCount == 1 %}The follow-up mail is handed on." +
      "{% else %}{{ mailCount }} of {{ writtenCount }} follow-up mails {% if mailCount == 1 %}is{% else %}are{% endif %} handed on.{% endif %} This agent sends nothing.",
  );
  assert.deepEqual(summary.inputs, ["mailCount", "writtenCount"].map((title) => ({ title, type: "integer", default: 0 })));
  for (const title of ["mailCount", "writtenCount"]) assert.equal(countDataEdges(`decisions.${title}`, `followup_summary.${title}`), 1);
  assert.ok(hasEdge("decisions_branch", "followup_summary"), "a run with no approved mail does not pass the closing statement");
  assert.deepEqual(
    refs.end.outputs.map((o) => o.title),
    ["followUpBundles", "followupBundleRef"],
    "the end node no longer carries the values the run hands on",
  );
});

/** The inputs a node CONSUMES: an EndNode names them under `outputs`, every
 *  other node declares `inputs`. */
function consumedInputs(node) {
  if (node.component_type === "EndNode") return node.outputs ?? [];
  return node.inputs ?? [];
}

/** Walk the flow the way the runtime loader does, returning each input it
 *  would demand from the StartStep. */
function unsourcedInputs() {
  const steps = new Map();
  for (const ref of oas.nodes ?? []) steps.set(ref.$component_ref, refs[ref.$component_ref]);
  const beginId = oas.start_node.$component_ref;
  const startTitles = new Set((steps.get(beginId)?.inputs ?? []).map((i) => i.title));
  const flowDataEdges = (oas.data_flow_connections ?? []).map((e) => ({
    from: e.source_node.$component_ref,
    key: `${e.destination_node.$component_ref}.${e.destination_input}`,
  }));
  const successors = (id) => controlEdges.filter((e) => e.from === id).map((e) => e.to);

  const violations = [];
  const visited = new Map();
  const queue = [[beginId, new Set()]];
  while (queue.length > 0) {
    const [id, incoming] = queue.pop();
    let produced = incoming;
    if (visited.has(id)) {
      const seen = visited.get(id);
      if ([...seen].every((k) => produced.has(k))) continue;
      produced = new Set([...produced].filter((k) => seen.has(k)));
    }
    visited.set(id, produced);

    const node = steps.get(id);
    if (!node) continue;
    if (id !== beginId) {
      for (const descriptor of consumedInputs(node)) {
        const key = `${id}.${descriptor.title}`;
        if (produced.has(key)) continue;
        if (Object.hasOwn(descriptor, "default")) continue;
        if (startTitles.has(descriptor.title)) continue;
        violations.push(key);
      }
    }

    const next = new Set(produced);
    for (const edge of flowDataEdges) if (edge.from === id) next.add(edge.key);
    for (const child of successors(id)) queue.push([child, new Set(next)]);
  }
  return violations;
}

test("every required step input has a source on every path that reaches it", () => {
  const found = unsourcedInputs();
  assert.deepEqual(
    found,
    [],
    "the runtime refuses to mount a flow whose step requires an input the StartStep does not carry: " + found.join(", "),
  );
});

test("an output message declares only inputs its template reads", () => {
  const offenders = [];
  for (const node of nodesOfType("OutputMessageNode")) {
    const rendered = outsideComment(node.message);
    for (const { title } of node.inputs ?? []) {
      if (!new RegExp(`\\b${title}\\b`).test(rendered)) offenders.push(`${node.id}.${title}`);
    }
  }
  assert.deepEqual(offenders, [], "the runtime rejects an input the template never reads: " + offenders.join(", "));
});

/** The runtime's rule for a declared default: it must fit the input's JSON
 *  schema type, and null fits only a type that names "null". */
function defaultFitsType(value, type) {
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) => {
    if (t === "null") return value === null;
    if (t === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
    if (t === "array") return Array.isArray(value);
    if (t === "string") return typeof value === "string";
    if (t === "boolean") return typeof value === "boolean";
    if (t === "number") return typeof value === "number";
    if (t === "integer") return Number.isInteger(value);
    return false;
  });
}

test("an output message's input defaults fit their declared type", () => {
  const offenders = [];
  for (const node of nodesOfType("OutputMessageNode")) {
    for (const input of node.inputs ?? []) {
      if (!Object.hasOwn(input, "default")) continue;
      if (!defaultFitsType(input.default, input.type)) {
        offenders.push(`${node.id}.${input.title}=${JSON.stringify(input.default)}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "the type of the default value of property is not compatible with its json schema: " + offenders.join(", "),
  );
});

test("(8) every start input the runtime demands is one the start form asks for", () => {
  const meta = start.metadata.cinatra;
  const required = meta.required ?? [];
  const hidden = meta.hidden ?? [];
  const platformWritten = ["cinatra_run_id", "agent_run_id"];
  const unasked = oas.inputs
    .filter((i) => !Object.hasOwn(i, "default"))
    .map((i) => i.title)
    .filter((title) => !platformWritten.includes(title))
    .filter((title) => !required.includes(title) || hidden.includes(title));
  assert.deepEqual(unasked, [], "the runtime demands an input the start form never asks for: " + unasked.join(", "));
  assert.ok(required.includes("followUpDays"), "the follow-up cadence is not asked for");
  assert.ok(!hidden.includes("followUpDays"), "the follow-up cadence is hidden from the start form");
  assert.equal(Object.hasOwn(meta, "inputRenderers"), false, "the cadence is drawn by a screen of its own again");
  const field = start.inputs.find((i) => i.title === "followUpDays");
  assert.ok(field && !Object.hasOwn(field, "default"), "the start form's cadence is defaulted away");
  const flowLevel = oas.inputs.find((i) => i.title === "followUpDays");
  assert.ok(flowLevel && !Object.hasOwn(flowLevel, "default"), "the flow's cadence input is defaulted away");
});

// The step's tool offer (cinatra-ai/cinatra#6431). A model step that declares no tool list is offered
// the whole toolbox at run time. Each model step declares exactly the tools it uses: an empty list
// means the step is offered no tool at all, the skill tools included, so a step that reads a skill
// names the skill kinds. The expected list of each model step is pinned in the table below, so a new
// model step fails this test until its expectation is written down here. A prompt is free text and is
// not parsed.
const OFFER_EXPECTED = {
  followup: ["objects_save"],
};
const OFFER_PKG = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// The run's built-in tool kinds a list may name (STEP_BUILTIN_TOOL_TYPES in the application).
const OFFER_BUILTIN_KINDS = ["shell", "container_skills", "web_search", "sandbox_execution"];
// Tools the application registers itself: the package needs no connector and no consumes entry for them.
const OFFER_CORE_TOOLS = ["objects_save"];
// Every model step (an ApiNode that calls the model bridge), found at any depth.
const offerModelSteps = (node, found = new Map()) => {
  if (Array.isArray(node)) for (const x of node) offerModelSteps(x, found);
  else if (node && typeof node === "object") {
    if (node.component_type === "ApiNode" && typeof node.url === "string" && node.url.endsWith("/api/llm-bridge")) {
      found.set(node.id, node);
    }
    for (const v of Object.values(node)) offerModelSteps(v, found);
  }
  return found;
};

test("every model step has a pinned expectation and declares exactly that list, in the form the run reads (red: a model step with no list or no expectation, a list that differs from the expectation, a duplicate, a blank, a name with a space or a capital, a tool the package is not entitled to)", () => {
  const steps = offerModelSteps(oas);
  assert.deepEqual([...steps.keys()].sort(), Object.keys(OFFER_EXPECTED).sort(), "every model step has an expected list, and every expected list a step");
  const consumed = (OFFER_PKG.cinatra.consumes ?? []).map((c) => c.primitive);
  for (const [id, step] of steps) {
    const cinatra = step.metadata?.cinatra ?? {};
    assert.ok(Object.hasOwn(cinatra, "tools"), `${id} declares metadata.cinatra.tools`);
    const list = cinatra.tools;
    assert.ok(Array.isArray(list), `${id}: the list is a list`);
    for (const name of list) {
      assert.equal(typeof name, "string", `${id}: an entry is text`);
      assert.notEqual(name.trim(), "", `${id}: an entry is not blank`);
      assert.ok(!/\s/.test(name), `${id}: ${name} holds no space`);
      assert.equal(name, name.toLowerCase(), `${id}: ${name} is lower case`);
      assert.ok(
        OFFER_BUILTIN_KINDS.includes(name) || OFFER_CORE_TOOLS.includes(name) || consumed.includes(name),
        `${id}: ${name} is neither a built-in kind, a tool of the application nor a primitive the package consumes`,
      );
    }
    assert.equal(new Set(list).size, list.length, `${id}: no name twice`);
    assert.deepEqual([...list].sort(), [...OFFER_EXPECTED[id]].sort(), `${id}: the list is the expected list`);
  }
});

test("no model step reads a skill, attaches a toolbox or needs a connector for its tools", () => {
  for (const [id, step] of offerModelSteps(oas)) {
    assert.ok(!Object.hasOwn(step.metadata?.cinatra ?? {}, "toolboxes"), `${id}: no toolboxes`);
    assert.ok(!Object.hasOwn(step.data ?? {}, "toolbox_ids"), `${id}: no toolbox_ids`);
  }
  assert.ok(!(OFFER_PKG.cinatra.dependencies ?? []).some((d) => d.kind === "skill" || d.kind === "connector"));
  assert.deepEqual(OFFER_PKG.cinatra.consumes ?? [], [], "the tools are the application's own: nothing to consume");
});
