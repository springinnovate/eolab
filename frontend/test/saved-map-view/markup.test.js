import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const markupUrl = new URL("../../index.html", import.meta.url);

test("saved map controls expose share, reset, undo, and open dialog", async () => {
  const markup = await readFile(markupUrl, "utf8");

  assert.match(markup, /id="copy-map-link"[^>]*title="Copy a link to this map view"/s);
  assert.match(markup, /id="copy-map-link-label">Copy map link</);
  assert.match(markup, /id="reset-map-view"[^>]*title="Restore the starting layers and map view"/s);
  assert.match(markup, /id="undo-reset-map-view"[^>]*hidden[^>]*>\s*Undo reset/s);
  assert.doesNotMatch(markup, /id="(?:save|open)-map-view"/);
  assert.doesNotMatch(markup, /id="open-map-view-file"/);
  assert.match(markup, /<dialog[^>]*id="saved-map-view-dialog"/s);
  assert.match(markup, /id="saved-map-view-dialog-url"[^>]*readonly[^>]*hidden/s);
  assert.match(markup, /id="show-unavailable-map-layers"[^>]*title="Review unavailable saved layers"[^>]*hidden/s);
  assert.doesNotMatch(markup, /id="confirm-open-map-view"/);
});

test("map publishers can tell who gets dataset access and which link to share", async () => {
  const markup = await readFile(markupUrl, "utf8");
  const publish = markup.split('id="publish-map-form"')[1].split("</form>")[0];
  assert.match(publish, /personal drawing.*creating browser|browser.*created.*personal drawing/i);
  assert.match(publish, /collaborative.*join.*own polygons/i);
  const consent = markup.match(/<input name="confirmed" type="checkbox">\s*([^<]+)/)?.[1];
  assert.equal(consent, "I have permission to share the listed datasets with anyone who has the map link and password.");
  assert.match(markup, /<ul id="shared-map-blocker-reasons">/);
  assert.match(markup, /aria-describedby="shared-map-blocker-reasons">Publish map<\/button>/);
  assert.match(markup, /<label>Shared map link<input id="publish-map-url"/);
  assert.match(markup, /<label>Private edit link<input id="publish-map-edit-link"/);
});
