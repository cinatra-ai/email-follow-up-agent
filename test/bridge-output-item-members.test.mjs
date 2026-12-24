// Bridge-output item members — the shape this agent's bridge outputs declare.
//
// The runtime asks the model for exactly the shape this agent declares: an
// object level with no declared members is sent CLOSED and EMPTY, so an answer
// carries nothing inside it. The drafting step returns the reference of the
// saved mails; the bundles the run hands on, one for each follow-up day, declare
// their members at the flow outputs, at the step that builds them and at the
// end node, which all carry the same value.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const components = oas.$referenced_components ?? {};

const DRAFT_MEMBERS = {
  recipientId: "string",
  contactId: "string",
  recipientName: "string",
  recipientEmail: "string",
  recipientCompany: "string",
  subject: "string",
  body: "string",
  followUpDay: "integer",
};
const typesOf = (members) => Object.fromEntries(Object.entries(members ?? {}).map(([name, m]) => [name, m.type]));

/** The member map a declaration carries, in either agentspec spelling. */
function declaredMembers(node) {
  if (!node || typeof node !== "object") return undefined;
  const own = node.properties;
  if (own && typeof own === "object") return own;
  const nested = node.json_schema;
  const members = nested && typeof nested === "object" ? nested.properties : undefined;
  return members && typeof members === "object" ? members : undefined;
}

/** The item declaration a declaration carries, in either agentspec spelling. */
function declaredItems(node) {
  if (!node || typeof node !== "object") return undefined;
  if (node.items !== undefined) return node.items;
  const nested = node.json_schema;
  return nested && typeof nested === "object" ? nested.items : undefined;
}

function outputNamed(outputs, title) {
  const found = (outputs ?? []).find((o) => o?.title === title);
  assert.ok(found, `no output titled ${title}`);
  return found;
}

test("the drafting step returns an object with the reference of the saved mails, as text", () => {
  assert.deepEqual(components.followup.outputs, [{ title: "followupBundleRef", type: "string" }]);
});

for (const [where, outputs] of [
  ["flow outputs", oas.outputs],
  ["hand_on node outputs", components.hand_on?.outputs],
  ["end node outputs", components.end?.outputs],
]) {
  test(`${where}: followUpBundles declares the members of a bundle, its mails and their revisions`, () => {
    const bundles = outputNamed(outputs, "followUpBundles");
    assert.equal(bundles.type, "array");
    const bundle = declaredMembers(declaredItems(bundles));
    assert.deepEqual(typesOf(bundle), {
      followUpDay: "integer", campaignId: "string", confirmedRecipientsRef: "string", callToAction: "string",
      draftBundle: "object", emailBodies: "array",
    });
    const saved = declaredMembers(bundle.draftBundle);
    assert.deepEqual(typesOf(saved), { type: "string", data: "object" });
    assert.deepEqual(typesOf(declaredMembers(declaredItems(declaredMembers(saved.data).drafts))), DRAFT_MEMBERS);
    assert.deepEqual(typesOf(declaredMembers(declaredItems(bundle.emailBodies))), {
      artifactId: "string", representationRevisionId: "string", contactId: "string",
    });
  });
}

test("no bridge output of this agent is left without declared members", () => {
  const freeForm = [];
  const walk = (node, path) => {
    if (!node || typeof node !== "object") return;
    const members = declaredMembers(node);
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (members) {
      for (const [name, member] of Object.entries(members)) walk(member, `${path}.${name}`);
    } else if (types.includes("object")) {
      freeForm.push(path);
    }
    const items = declaredItems(node);
    if (items !== undefined) {
      walk(items, `${path}[]`);
    } else if (types.includes("array")) {
      freeForm.push(`${path}[]`);
    }
  };
  for (const [id, comp] of Object.entries(components)) {
    if (comp?.component_type !== "ApiNode") continue;
    if (typeof comp.url !== "string" || !comp.url.endsWith("/api/llm-bridge")) continue;
    for (const out of comp.outputs ?? []) walk(out, `${id}/${out?.title}`);
  }
  assert.deepEqual(freeForm, []);
});
