// The first mails are read by the delivery agent's own steps (cinatra-ai/cinatra#6837).
//
// The flow carries a copy of the steps with which the delivery agent reads and
// checks the mails of a send. fixtures/email-delivery-agent-0.1.10.oas.json is that
// agent's flow, byte for byte, with the test email that goes out before its send
// (cinatra-ai/cinatra#4860). These arms hold every copied step
// equal to it, name what is left out, and hold the wiring of the copy to the
// source's own wiring. A later version of the delivery agent is taken by
// replacing the fixture, and then shows here as a difference.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(here, ...p));
const FIXTURE = read("fixtures", "email-delivery-agent-0.1.10.oas.json");
const source = JSON.parse(FIXTURE);
const oas = JSON.parse(read("..", "cinatra", "oas.json"));
const pkg = JSON.parse(read("..", "package.json"));
const PACKAGE = "@cinatra-ai/email-delivery-agent";
const PREFIX = "email-delivery-agent__";
const copy = oas.$referenced_components["email-delivery-agent-subflow"];
const steps = source.$referenced_components;
const refOf = (r) => r.$component_ref;

/** The copy's value with the renamed step ids read back. */
function back(value) {
  if (typeof value === "string") return value.startsWith(PREFIX) && Object.hasOwn(steps, value.slice(PREFIX.length)) ? value.slice(PREFIX.length) : value;
  if (Array.isArray(value)) return value.map(back);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [back(k), back(v)]));
  return value;
}
const copied = back(copy.$referenced_components);
const isStep = (id) => !/Edge$/.test(steps[id].component_type);
const record = copy.metadata.cinatra;
const leftOut = record.embeddedDifferences.filter((d) => d.path === "").map((d) => d.step);

test("the fixture is the delivery agent's flow at version 0.1.10, byte for byte", () => {
  const blob = createHash("sha1").update(`blob ${FIXTURE.length}\0`).update(FIXTURE).digest("hex");
  assert.equal(blob, "3428991216dbfa1a07d0bc96ea25033f7b6e7aab");
  assert.equal(record.packageName, PACKAGE);
  assert.equal(record.packageVersion, "0.1.10");
  const edge = pkg.cinatra.dependencies.find((d) => d.packageName === PACKAGE);
  assert.equal(edge?.kind, "agent");
  assert.equal(edge.requirement, "required");
  assert.equal(edge.versionConstraint.range, "^0.1.10");
});

test("every copied step equals the source's step, but for what the end hands on and the key about publishing", () => {
  assert.ok(Object.keys(copy.$referenced_components).every((id) => id.startsWith(PREFIX)));
  for (const [id, step] of Object.entries(copied)) {
    if (id === "end") {
      const { outputs, ...rest } = step;
      const { outputs: sold, ...own } = steps.end;
      assert.deepEqual(rest, own);
      assert.deepEqual(outputs.map((o) => o.title), ["recipients", "emailBodies", "callToAction", "listRef", "contents"]);
    } else {
      // Core admits no declaration about publishing in this agent, also not `false`.
      const own = structuredClone(steps[id]);
      if (id === "resolve_send") {
        assert.equal(own.metadata.cinatra.publishes, false);
        delete own.metadata.cinatra.publishes;
      }
      assert.deepEqual(step, own, id);
    }
  }
});

test("the copy names every difference it has, each with its reason, and no other", () => {
  assert.deepEqual([...leftOut].sort(), Object.keys(steps).filter((id) => isStep(id) && !Object.hasOwn(copied, id)).sort());
  assert.deepEqual(record.embeddedDifferences.filter((d) => d.path !== "").map((d) => [d.step, d.path]), [["resolve_send", "/metadata/cinatra/publishes"], ["end", "/outputs"]]);
  assert.ok(record.embeddedDifferences.every((d) => typeof d.reason === "string" && d.reason.trim() !== ""));
  assert.ok(leftOut.includes("send"), "the copy sends");
  assert.ok(leftOut.includes("test_send"), "the copy sends a test email");
  assert.ok(leftOut.every((id) => /^(sender_|file_|test_|read_file_list$|send$|read_items_used$|delivery_summary$)/.test(id)), leftOut.join(", "));
});

test("the copied steps are wired as in the source, from the first check to the end of the reading", () => {
  const control = (flow) => flow.control_flow_connections.map((e) => `${refOf(e.from_node)}:${e.from_branch ?? ""} ${refOf(e.to_node)}`);
  const data = (flow) => flow.data_flow_connections.map((e) => `${refOf(e.source_node)}.${e.source_output} ${refOf(e.destination_node)}.${e.destination_input}`);
  const ends = (edge) => edge.split(" ").map((x) => x.split(/[:.]/)[0]);
  const kept = (edges) => edges.filter((e) => ends(e).every((id) => Object.hasOwn(copied, id)));
  const own = back(copy);
  assert.deepEqual(control(own).sort(), [...kept(control(source)), "start: send_inputs_wrap", "resolve_send_branch:ok end"].sort());
  assert.deepEqual(data(own).sort(), [
    ...kept(data(source)).filter((e) => ends(e)[1] !== "end"),
    "resolve_send.recipients end.recipients", "resolve_send.emailBodies end.emailBodies", "resolve_send.callToAction end.callToAction",
    "send_inputs.listRef end.listRef", "read_send_bodies.contents end.contents",
  ].sort());
  assert.deepEqual(own.inputs, source.inputs);
  assert.deepEqual(own.outputs, copied.end.outputs);
});

test("no step of the flow declares anything about publishing: core alone decides which write a person confirms", () => {
  const declaring = [];
  const walk = (value, path) => {
    if (value === null || typeof value !== "object") return;
    if (Object.hasOwn(value.metadata?.cinatra ?? {}, "publishes") || Object.hasOwn(value.metadata?.cinatra ?? {}, "publishRows")) declaring.push(path);
    for (const [key, child] of Object.entries(value)) walk(child, `${path}/${key}`);
  };
  walk(oas, "");
  assert.deepEqual(declaring, []);
});
