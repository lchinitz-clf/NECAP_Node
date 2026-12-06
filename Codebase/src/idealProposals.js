/**
 * Loads and serves the "ideal proposal" comparison topics used by the
 * Ask form's optional compare-against-an-ideal mode — see
 * idealProposals.json at the project root for the actual data, and the
 * "Comparing against an ideal proposal" section in README.md for the
 * full design, including the alternative approach NOT implemented
 * here (folding the ideal content into the system prompt instead of
 * the question) in case this one doesn't work well in practice and a
 * switch is worth trying later.
 *
 * Deliberately NOT embedded/vectorized anywhere, and NOT cached in
 * memory: loadTopics() re-reads idealProposals.json from disk on every
 * call, so editing that file takes effect on the very next request —
 * no re-embedding step, no server restart, matching the "just a file
 * you can open and edit" philosophy store.json already uses elsewhere
 * in this app. The file is expected to stay small (a handful of
 * topics, each a handful of attributes), so re-parsing it per request
 * is cheap enough that always-fresh is worth more here than the
 * marginal cost saved by caching it.
 */

const fs = require('fs');
const path = require('path');

const IDEAL_PROPOSALS_PATH = path.join(__dirname, '..', 'benchmarkData', 'idealProposals.json');

// Last-resort fallback only — used when idealProposals.json itself
// doesn't define a file-level `defaultCompareInstruction` either (e.g.
// a minimal or very old file). The normal, hand-editable default lives
// in the JSON file, not here: see getTopic()'s fallback chain below.
const HARDCODED_FALLBACK_COMPARE_INSTRUCTION =
	  "Answer the question or address the criterion below thoroughly and directly, using only the " +
	  "material provided. Include every specific figure, number, example, or detail you find, even if " +
	  "you can only address part of what's asked. Do not skip straight to a judgment - give the full, " +
	  "direct answer first.\n\n" +
	  "After your direct answer, give a verdict: Matches if the material fully answers or satisfies " +
	  "what's asked, Falls short if it partially addresses it or gives less than what's asked, Exceeds " +
	  "if it goes beyond what's asked, or Not addressed if the material says nothing relevant to this " +
	  "at all.\n\n" +
	  "If more than one attribute is listed above, address them one at a time, in order: give each " +
	  "attribute its own direct answer followed by its own verdict, clearly labeled by that attribute's " +
	  "name, and do not blend separate attributes' information together into a single combined answer " +
	  "or verdict.";

/**
 * Reads and parses idealProposals.json fresh from disk.
 *
 * A missing file yields an empty topic list rather than an error —
 * this whole feature is optional, and an installation that's never
 * set it up (or a fresh checkout before anyone's populated it) should
 * still run normally, just with nothing to offer in the compare-mode
 * dropdown. A file that exists but is malformed (bad JSON, or missing
 * the top-level "topics" array) throws instead, since that's a real
 * configuration mistake worth surfacing rather than silently ignoring.
 *
 * @returns {{defaultCompareInstruction?: string|string[], topics: Array<{id: string, label: string, description?: string, compareInstruction?: string|string[], attributes: Array<{name: string, proposal: string}>}>}}
 */
function loadTopics() {
  if (!fs.existsSync(IDEAL_PROPOSALS_PATH)) return { topics: [] };

  const raw = fs.readFileSync(IDEAL_PROPOSALS_PATH, 'utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`idealProposals.json is not valid JSON: ${err.message}`);
  }
  if (!data || !Array.isArray(data.topics)) {
    throw new Error('idealProposals.json must have a top-level "topics" array.');
  }
  return data;
}

/**
 * Writes `data` to idealProposals.json, replacing its entire contents —
 * the save-side counterpart to loadTopics(), following the same "just
 * a file" philosophy documented in this module's own header comment:
 * no locking, no partial/merge writes, no in-memory cache to keep in
 * sync. Every route in index.js that creates, overwrites, or deletes a
 * topic (see the Rubric Control feature in README.md) follows the same
 * read-modify-write pattern: loadTopics() to get the current contents,
 * change just the `topics` array in memory, then saveTopics() the
 * whole thing back — so defaultCompareInstruction and any other
 * top-level field a person hand-edited into the file are preserved
 * automatically as long as callers always start from a fresh
 * loadTopics() rather than constructing `data` from scratch.
 *
 * Minimal shape validation only (a top-level "topics" array) — same
 * bar loadTopics() itself enforces, not full per-topic schema
 * checking, since the route handlers above this already validate the
 * specific fields they accept from a request body before ever
 * reaching here.
 *
 * @param {{defaultCompareInstruction?: string|string[], topics: Array<Object>}} data
 * @throws {Error} if `data` doesn't have a top-level "topics" array.
 */
function saveTopics(data) {
  if (!data || !Array.isArray(data.topics)) {
    throw new Error('Cannot save idealProposals.json: data must have a top-level "topics" array.');
  }
  fs.writeFileSync(IDEAL_PROPOSALS_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

/**
 * Lean summary of every topic, for populating the Ask form's dropdown:
 * id (the value actually submitted back in a query) plus label and
 * description (display only). Deliberately excludes attributes and
 * compareInstruction — the browser only ever needs to say WHICH topic
 * was picked, never the substance of it. The actual "ideal" content
 * stays server-side and is folded in only when a query names that
 * topic's id, the same "client sends a name/id, server resolves the
 * behavior" pattern chatModel and embedModel already use.
 * `attributeCount` is included too (added for the Rubric Control UI's
 * topic list — see index.html/script.js — so it can show how many
 * attributes each topic has without a second request per topic); it's
 * a harmless addition for the Ask form's dropdown, which simply never
 * reads that field.
 * @returns {Array<{id: string, label: string, description: string|undefined, attributeCount: number}>}
 */
function listTopicSummaries() {
  return loadTopics().topics.map(({ id, label, description, attributes }) => ({
    id,
    label,
    description,
    attributeCount: Array.isArray(attributes) ? attributes.length : 0,
  }));
}

/**
 * Normalizes a `compareInstruction`/`defaultCompareInstruction` value
 * from idealProposals.json into a single string. Accepts either form
 * the JSON field can take: the original plain string, or an array of
 * paragraph strings — one array entry per paragraph, joined back
 * together with a blank line between them. The array form exists
 * purely for readability/hand-editing: a long instruction as one
 * escaped, line-wrapped JSON string (every paragraph break written
 * out as a literal `\n\n`) is genuinely hard to read or edit by hand;
 * as an array, each paragraph is just its own line in the file, no
 * `\n` escaping needed anywhere (JSON's usual `"` escaping inside a
 * paragraph's own text still applies either way — that's unavoidable
 * in JSON regardless of which form is used).
 *
 * @param {string|string[]|undefined} value
 * @returns {string|undefined} undefined if `value` was missing or
 *   neither a string nor an array — callers' own fallback chains
 *   (see getTopic() below) still apply in that case.
 */
function resolveInstructionText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.filter((p) => typeof p === 'string').join('\n\n');
  }
  return undefined;
}

/**
 * Looks up one topic by id, full detail included — used server-side
 * once a query actually requests this topic. Returns undefined if no
 * topic with that id exists (including when idealProposals.json is
 * missing entirely).
 *
 * The returned topic's `compareInstruction` is always populated (as a
 * single string, whichever form it was written in — see
 * resolveInstructionText() above), resolved through a three-level
 * fallback: the topic's own `compareInstruction` if it set one (the
 * rare case — a topic that genuinely needs different phrasing from
 * every other topic), else the file's top-level
 * `defaultCompareInstruction` (the normal case — one general
 * instruction, hand-editable in idealProposals.json, shared by every
 * topic that doesn't override it), else HARDCODED_FALLBACK_COMPARE_INSTRUCTION
 * as a last resort if the file doesn't define a file-level default
 * either. Resolving this here, once, keeps composeComparisonQuestion()
 * below simple — it just reads `topic.compareInstruction` as a plain
 * string and doesn't need to know either this fallback chain or the
 * string-vs-array question exists at all.
 * @param {string} id
 * @returns {object|undefined}
 */
function getTopic(id) {
  const data = loadTopics();
  const topic = data.topics.find((t) => t.id === id);
  if (!topic) return undefined;
  return {
    ...topic,
    compareInstruction:
      resolveInstructionText(topic.compareInstruction) ||
      resolveInstructionText(data.defaultCompareInstruction) ||
      HARDCODED_FALLBACK_COMPARE_INSTRUCTION,
  };
}

/**
 * Resolves and returns just the DEFAULT comparison instruction — the
 * text a topic falls back to when it doesn't set its own
 * `compareInstruction` — without needing a topic id at all. Same
 * bottom two levels of getTopic()'s own three-level fallback chain
 * (see that function's doc comment): idealProposals.json's file-level
 * `defaultCompareInstruction` if it's set, else
 * HARDCODED_FALLBACK_COMPARE_INSTRUCTION as the last resort.
 * Deliberately never looks at any one topic's own override — that's
 * the whole point of calling this "the default" rather than "the
 * effective instruction for topic X."
 *
 * Added for the Rubric Control editor's "view default comparison
 * instruction" disclosure (see GET /rubric/default-compare-instruction
 * in index.js, and the matching UI in script.js/index.html) — before
 * this existed, a person deciding whether a topic needed its own
 * override had no way to see what it would fall back to without
 * reading idealProposals.json/this source file directly. Equally
 * useful on its own merits any time code needs "the shared default"
 * specifically, without the overhead of loading a topic that doesn't
 * exist just to read its resolved compareInstruction.
 * @returns {string}
 */
function getDefaultCompareInstruction() {
  const data = loadTopics();
  return resolveInstructionText(data.defaultCompareInstruction) || HARDCODED_FALLBACK_COMPARE_INSTRUCTION;
}

/**
 * Turns one topic into the actual text folded into the question for a
 * comparison query — this is "approach 1" from README.md's "Comparing
 * against an ideal proposal" section: the result of this function
 * becomes (or is very nearly) the `question` passed to
 * buildRagMessages() in index.js, i.e. the literal user-turn message
 * the chat model sees. That's what makes this approach different from
 * just adding an instruction to the system prompt — selecting a topic
 * steers not just how the model is told to talk about whatever got
 * retrieved, but (via composeRetrievalQuery() below, NOT this
 * function — see its own doc comment for why the two are deliberately
 * different texts) which chunks get retrieved in the first place.
 *
 * IMPORTANT: despite the "approach 1" framing above, this function's
 * output is no longer what gets embedded for retrieval — only what
 * gets sent to the chat model. It used to be both (hence the doc
 * comments elsewhere still describing this as "the text that drives
 * both retrieval and the prompt"), until a real failure surfaced the
 * problem with that: this text includes not just the attribute(s)
 * being asked about but the RUBRIC START/END wrapper, the scopeGuard
 * sentence, and every paragraph of compareInstruction — a few hundred
 * words of "compare the rubric to the proposal, note whether it
 * matches, falls short of, or exceeds..." instructional boilerplate
 * that's nearly IDENTICAL across every attribute in every topic.
 * Embedding all of that pulls the query embedding toward that shared
 * boilerplate and away from the attribute's own specific subject
 * matter, which in practice retrieved a chunk of generic "nature-based
 * solutions" text for a rubric item specifically about wind-buffering
 * wetlands — a chunk a plain, bare-attribute-text search (what
 * composeRetrievalQuery() below now provides instead) did not
 * retrieve at all. See composeRetrievalQuery()'s doc comment for the
 * full reasoning, and the "Comparing against an ideal proposal"
 * section of README.md for the write-up of this split.
 *
 * @param {object} topic - as returned by getTopic() — note that its
 *   `compareInstruction` is expected to already be resolved (getTopic()
 *   does this), so passing a raw topic object pulled directly out of
 *   loadTopics().topics instead would skip the file-level-default and
 *   per-topic-override fallback chain; the `|| HARDCODED_FALLBACK...`
 *   below only guards the (unlikely) case of `compareInstruction`
 *   being missing entirely, e.g. from such a raw/unresolved object.
 * @param {string} [userQuestion] - whatever the user additionally typed
 *   into the question box, if anything. Appended as extra guidance
 *   rather than replacing the topic's own content, so a reviewer can
 *   still narrow a comparison ("...focusing especially on the
 *   environmental review process") without losing the rest of the
 *   ideal attributes.
 * @param {Array<{name: string, proposal: string}>} [attributesOverride] -
 *   a subset of the topic's attributes to fold in instead of the whole
 *   list — this is what makes per-batch comparison questions possible
 *   (see batchAttributes() below and the "attributes per call" setting
 *   in index.js's /query and /query/stream). Omit to use every one of
 *   the topic's attributes, i.e. today's un-batched behavior.
 * @returns {string}
 */
function composeComparisonQuestion(topic, userQuestion, attributesOverride) {
  const attributes = attributesOverride || topic.attributes || [];
  // Deliberately NOT `${a.name}: ${a.proposal}` (that was this line's
  // shape until this comment was added) -- bare proposal text only,
  // now. This was a conscious decision, not an oversight: an
  // attribute's `name` can carry category/sub-category language the
  // `proposal` text itself doesn't -- a real example that prompted
  // this change was a name ending "... - Nature based solutions"
  // paired with a proposal that only asked "What measures will be
  // implemented to improve water use in agriculture?" -- and the chat
  // model used that extra name-only language when grading, even
  // though composeRetrievalQuery() below deliberately never searches
  // for it (see that function's own doc comment for why not). That let
  // grading hold a proposal accountable to material retrieval was
  // never even asked to find. Checked first, rather than assumed: this
  // was only done after confirming (by listing every proposal in the
  // topic actually hit by this) that no sibling attributes share
  // generic/duplicate proposal text differentiated only by name --
  // i.e. this isn't discarding a real distinguishing piece of
  // information between otherwise-identical rows, just a field that
  // was never searched for and, in this rubric, wasn't needed to make
  // each proposal's own ask specific enough to grade on its own.
  // `name` is still shown everywhere else (results table, report,
  // CSV) -- this is the ONLY place it's deliberately left out.
  //
  // To revert: change the `.map()` below back to
  //   .map((a) => `- ${a.name}: ${a.proposal}`)
  // AND see the scopeGuard comment further down in this same
  // function -- that one also had to change, for the same reason, and
  // both need to revert together or the name will still leak into the
  // prompt through scopeGuard alone.
  const attributeLines = attributes
    .map((a) => `- ${a.proposal}`)
    .join('\n');

  const instruction = topic.compareInstruction || HARDCODED_FALLBACK_COMPARE_INSTRUCTION;

  // Wrapped in explicit start/end markers rather than just left as a
  // list a compareInstruction refers back to with a word like "above"
  // — a purely positional reference like that is exactly the kind of
  // thing a small/weak chat model can lose track of once there's a
  // system message, a batch of proposal text, and this instruction
  // all competing for its attention. A named landmark ("the list
  // between RUBRIC START and RUBRIC END") is unambiguous regardless of
  // model size or how this question gets batched. See buildRagMessages()
  // in index.js for the matching PROPOSAL START/PROPOSAL END markers
  // around the retrieved document material this gets compared against
  // — both use two plain words rather than a colon-suffixed single
  // label like "RUBRIC:", specifically so neither marker resembles a
  // `[Source: file, chunk N]` citation tag closely enough for a weak
  // model to cite the marker itself by mistake (see buildRagMessages()'
  // own doc comment for the real failure this caused before that fix).
  // The wrapper word itself is normally "RUBRIC" -- but when `topic` is
  // the synthetic Best Practices subset (topic.isBestPractices, set
  // only by buildBestPracticesTopic() in index.js) AND this comparison
  // is being run against a saved Rubric Control topic's own attributes
  // (see buildRubricMatches() below and its use in index.js's /query
  // and /query/stream), buildRagMessages() in index.js ALSO wraps that
  // second, literal rubric's text in its own START/END-marked block.
  // Two blocks both called "RUBRIC" in the same prompt would be
  // genuinely ambiguous -- not just a cosmetic naming clash -- so this
  // one is called "BENCHMARK" instead whenever the topic in play is the
  // Best Practices subset, which is a more accurate word for it anyway
  // (these are real-world benchmark entries, not a hand-authored
  // rubric). A hand-authored Rubric Control topic compared against
  // workspace documents (today's main comparison mode) never sets
  // isBestPractices, so it keeps saying "RUBRIC" exactly as before --
  // this rename is scoped to the one case that actually needs it.
  const wrapperWord = topic.isBestPractices ? 'BENCHMARK' : 'RUBRIC';
  const rubricBlock = `${wrapperWord} START\n${attributeLines}\n${wrapperWord} END`;

  // A separate, code-generated guard against a real failure mode seen
  // in practice even with a single-attribute batch (attributesPerCall
  // set to 1, so the model is asked about exactly ONE attribute and
  // nothing else is even in the rubric block above): a weak model
  // still went on to invent commentary about a DIFFERENT attribute id
  // it was never given ("HW2 is not present in this proposal..."),
  // apparently free-associating from naming patterns in the source
  // material or its own training rather than anything actually in
  // this prompt. Naming the exact attribute(s) actually in play here,
  // in plain generated text rather than relying on the (user-edited,
  // easy to fall out of sync) compareInstruction to cover this case,
  // gives the model one more concrete, hard-to-misread anchor for
  // what it's allowed to talk about. This doesn't guarantee
  // compliance from every model — nothing here can force that — but
  // costs nothing to include, and responseParser.js's quote-boundary
  // trimming (see its module doc comment) already discards whatever
  // a model says about other attributes after its real answer, so
  // this is a second layer on top of that safety net, not a
  // replacement for it.
  // Same reasoning as wrapperWord above: "rubric item" here is generic
  // English for "entry in the list I'm being asked about," not a
  // literal reference to the markers -- but once a run can ALSO involve
  // a second, literal rubric (the material being checked, not the
  // thing being asked about), using the word "benchmark" instead for
  // that case keeps the two unmistakably separate rather than relying
  // on a reader (human or model) to infer which "rubric" is meant.
  const itemWord = topic.isBestPractices ? 'benchmark item' : 'rubric item';
  // Deliberately no longer quotes a.name here (this used to be
  // `const attributeNames = attributes.map((a) => \`"${a.name}"\`).join(', ');`,
  // referenced from both branches below as ${attributeNames}) --
  // leaving that in place would have silently undone the point of
  // dropping the name from attributeLines above, since scopeGuard is
  // folded into the exact same prompt either way, right below
  // rubricBlock. Points at the RUBRIC START/END landmark instead --
  // the same "a named landmark beats a positional 'above'" reasoning
  // the wrapperWord comment above already uses for rubricBlock itself
  // -- so this still anchors the model to exactly the item(s) actually
  // in play without naming them.
  //
  // Only exercised, and only verified safe, for the single-attribute
  // case (attributes.length === 1) -- the only one actually in use
  // today, since "Attributes per call" defaults to, and in practice
  // stays at, 1. The `else` branch below still runs without error for
  // more than one attribute, but can no longer single any of them out
  // by name within that batch, and compareInstruction (see
  // HARDCODED_FALLBACK_COMPARE_INSTRUCTION above, and very likely
  // whatever's hand-written in idealProposals.json's own
  // defaultCompareInstruction) separately asks the model to label each
  // attribute's answer "by that attribute's name" once more than one
  // is batched together -- an instruction this change makes
  // impossible to follow literally, since no attribute is named
  // anywhere in the prompt once attributes.length > 1 either.
  // Revisit both of those if "Attributes per call" ever goes above 1
  // again.
  //
  // To revert: restore
  //   const attributeNames = attributes.map((a) => `"${a.name}"`).join(', ');
  // and use ${attributeNames} in place of the "listed between ...
  // START and ... END above" phrase in both branches below (undo this
  // together with the attributeLines revert above, not on its own).
  const scopeGuard = attributes.length === 1
    ? `You are being asked about exactly the one ${itemWord} listed between ${wrapperWord} START and ${wrapperWord} END above, and no other. Do not mention, evaluate, compare against, or speculate about any other attribute or ${itemWord} — not one from a previous question, not one you recognize from the source material's own structure or numbering, and not one from your own general knowledge — even if it seems related. Respond only about that one ${itemWord} and nothing else.`
    : `You are being asked about exactly the ${attributes.length} ${itemWord}s listed between ${wrapperWord} START and ${wrapperWord} END above, and no others. Do not mention, evaluate, compare against, or speculate about any other attribute or ${itemWord} — not one from a previous question, not one you recognize from the source material's own structure or numbering, and not one from your own general knowledge — even if it seems related.`;

  const parts = [
    `An ideal ${topic.label} proposal has the following attributes:`,
    rubricBlock,
    scopeGuard,
    instruction,
  ];

  if (userQuestion && userQuestion.trim()) {
    parts.push(`Additional guidance from the reviewer: ${userQuestion.trim()}`);
  }

  return parts.join('\n\n');
}

/**
 * Builds JUST the text that should be embedded for retrieval when a
 * comparison topic is active — deliberately NOT composeComparisonQuestion()
 * above, which is what actually gets sent to the chat model as the
 * user-turn message. The two used to be the same text (one function,
 * doing double duty), until a real case showed why that was a bug:
 * composeComparisonQuestion()'s output is mostly instructional
 * boilerplate — the RUBRIC START/END wrapper, the scopeGuard sentence,
 * and every paragraph of compareInstruction ("compare the rubric to
 * the proposal, note whether it matches, falls short of, or
 * exceeds...") — and that boilerplate is nearly IDENTICAL across every
 * attribute in every topic. Embedding all of it for retrieval pulls
 * the query embedding toward that shared instructional language and
 * away from the attribute's own specific subject matter, diluting
 * exactly the signal retrieval depends on.
 *
 * The concrete failure this caused, confirmed by directly comparing
 * retrieved chunks with retrievalQuery exposed in the UI (see the
 * "sources" event in index.js): a rubric item asking specifically
 * about "coastal wetlands or dune systems that buffer WIND impacts"
 * retrieved a chunk of generic "nature-based solutions" boilerplate
 * (ecosystems, biodiversity, reciprocity with the land — nothing
 * about wind specifically) when run through comparison mode, but
 * correctly came back "I do not have that information" when the exact
 * same substantive question was typed directly into the plain Ask
 * form. Both requests searched the same store — the only real
 * difference was what text got embedded to search it. This function
 * makes comparison mode do the same thing the plain form already did
 * correctly: embed only the substance being searched for, not the
 * instructions about how to answer once something's found. The chat
 * model still receives the FULL composeComparisonQuestion() text
 * (with every instruction intact) as its own separate message — this
 * only changes what steers retrieval.
 *
 * IMPORTANT: this deliberately embeds ONLY each attribute's `proposal`
 * text, NOT its `name`. That wasn't the original design — an earlier
 * version embedded `"<name>: <proposal>"`, on the reasoning that the
 * name might carry useful searchable context too — but comparing
 * retrieved chunks side by side (same store, three retrieval texts:
 * bare proposal text, "<name>: <proposal>", and the full
 * composeComparisonQuestion() output) proved that was itself the
 * entire remaining source of drift once the instructional boilerplate
 * was already removed: `name` fields built by joining several
 * spreadsheet columns (e.g. "HW10 - Adaptation Strategies &
 * Long-Term Actions - Nature-based solutions" — see
 * excel_to_json.py's JOIN_SEPARATOR) carry broad category language
 * ("Adaptation Strategies," "Nature-based solutions") that's shared
 * across many attributes in the same category, and prepending it
 * pulled the retrieval embedding toward that shared category instead
 * of staying anchored to the specific proposal sentence — "<name>:
 * <proposal>" and the full instructional text retrieved the identical
 * (wrong) chunk set, while the bare proposal text alone retrieved the
 * same chunks as typing the sentence directly into the plain Ask
 * form. `name` is still what gets shown to the person (in the rubric
 * block, in the results table, everywhere else) — it's excluded ONLY
 * from what gets embedded here.
 *
 * @param {object} topic
 * @param {string} [userQuestion] - same meaning as in
 *   composeComparisonQuestion() above — folded in here too, so a
 *   reviewer's own typed guidance still steers retrieval, not just the
 *   model's eventual answer.
 * @param {Array<{name: string, proposal: string}>} [attributesOverride] -
 *   same meaning as in composeComparisonQuestion() above — this batch's
 *   attributes, or every one of the topic's if omitted.
 * @returns {string}
 */
function composeRetrievalQuery(topic, userQuestion, attributesOverride) {
  const attributes = attributesOverride || topic.attributes || [];
  // `|| a.name` is only a last-resort fallback for a malformed
  // attribute with no `proposal` text at all — normal attributes
  // always have one, and this never adds `name` alongside a `proposal`
  // that's already there (see the doc comment above for why not).
  const attributeLines = attributes
    .map((a) => a.proposal || a.name || '')
    .filter(Boolean)
    .join('\n');

  return userQuestion && userQuestion.trim()
    ? `${attributeLines}\n\n${userQuestion.trim()}`
    : attributeLines;
}

/**
 * Splits a topic's attributes into batches for the "attributes per
 * call" Advanced setting — the fix for a comparison with a lot of
 * attributes growing one giant question (and one giant embed+chat
 * call) without bound. Each batch becomes its own retrieval + chat
 * call in index.js's /query and /query/stream, via its own
 * composeComparisonQuestion(topic, question, batch) call.
 *
 * @param {Array<{name: string, proposal: string}>} attributes
 * @param {number} [attributesPerCall] - how many attributes per batch.
 *   Follows the same "blank/0 means don't restrict" convention as
 *   maxTokens and numCtx elsewhere in this app: undefined, 0, a
 *   negative number, or a number at least as large as the attribute
 *   count all just mean "one batch with everything" — today's
 *   behavior, unchanged. Anything else splits `attributes` into
 *   consecutive chunks of that size (the last chunk may be smaller).
 * @returns {Array<Array<{name: string, proposal: string}>>} always at
 *   least one batch (an empty array if `attributes` itself is empty),
 *   so callers can always do `for (const batch of batchAttributes(...))`
 *   without a special case for "no topic"/"no attributes".
 */
function batchAttributes(attributes, attributesPerCall) {
  const list = attributes || [];
  if (!attributesPerCall || attributesPerCall <= 0 || attributesPerCall >= list.length) {
    return [list];
  }
  const batches = [];
  for (let i = 0; i < list.length; i += attributesPerCall) {
    batches.push(list.slice(i, i + attributesPerCall));
  }
  return batches;
}

/**
 * Whether a single attribute should be included in an actual
 * rubric-analysis run. Defaults to true when `included` is missing
 * entirely (or is anything other than the literal boolean `false`) —
 * this is what keeps every pre-existing entry in idealProposals.json
 * written before this field existed behaving exactly as it always has,
 * with no one-time migration required. Only an explicit `included:
 * false` excludes an attribute.
 * @param {{included?: boolean}} attribute
 * @returns {boolean}
 */
function isAttributeIncluded(attribute) {
  return !attribute || attribute.included !== false;
}

/**
 * Filters a topic's attributes down to just the ones that should
 * actually be analyzed, per isAttributeIncluded() above. Used once,
 * upstream of batchAttributes(), by the /query and /query/stream
 * routes in index.js — everything downstream of that filtering point
 * (batchAttributes, composeComparisonQuestion, composeRetrievalQuery,
 * parseComparisonAnswer) never needs to know this field exists at all.
 * Other callers (the Rubric Control editor's load/edit/export routes)
 * intentionally do NOT use this — they work with the topic's full,
 * unfiltered attribute list, since excluded attributes should still be
 * visible and editable, just skipped when actually running an
 * analysis.
 * @param {{attributes?: Array<{included?: boolean}>}} topic
 * @returns {Array<Object>}
 */
function getIncludedAttributes(topic) {
  const attributes = (topic && topic.attributes) || [];
  return attributes.filter(isAttributeIncluded);
}

/**
 * Turns a Rubric Control topic's own attributes into a synthetic
 * `matches` array — the same shape hybridSearch() returns in
 * src/hybridSearch.js ({id, sourceFile, chunkIndex, text, score}) — so
 * that buildRagMessages()/parseComparisonAnswer()/resolveCitation() in
 * index.js and src/responseParser.js can all run completely unchanged
 * when what's being compared against is a saved rubric's own attribute
 * list instead of a workspace's retrieved chunks. Built for the Best
 * Practices Comparison tab's "compare against a rubric" mode (see
 * index.js's /query and /query/stream): there, `topic` (in the sense
 * those routes already use the word) is the hazard/state-filtered Best
 * Practices subset — the thing being asked about — and this function's
 * return value stands in for `matches` — the material being checked —
 * built from a DIFFERENT, separately selected Rubric Control topic
 * instead of a hybridSearch() call. No embedding or retrieval happens
 * anywhere in that path; every attribute of the selected rubric is
 * simply handed over, every time, in full.
 *
 * Deliberately filtered through getIncludedAttributes() above, same as
 * every other consumer of a topic's attributes — an attribute someone
 * excluded from Rubric Control's own analyses (e.g. a draft entry not
 * ready to be judged against yet) shouldn't silently count as a
 * possible match here either.
 *
 * `sourceFile` is the rubric topic's own label and `chunkIndex` is the
 * attribute's position in its (already-filtered) attribute list — the
 * same role a real chunk's sourceFile/chunkIndex play, so a model's
 * "[Source: X, chunk N]" citation always resolves back to one specific,
 * real rubric attribute, both for a person reading the result and for
 * resolveCitation()'s own verbatim-quote check in
 * src/responseParser.js. `text` combines the attribute's name and its
 * proposal text (unlike composeRetrievalQuery() above, which
 * deliberately omits `name` from what gets EMBEDDED for retrieval —
 * see that function's own doc comment for why — there is no retrieval
 * happening here at all, so that concern doesn't apply; including
 * `name` just gives the model, and a person reading a cited quote, a
 * bit more context for what was matched).
 *
 * `attributeName` carries that same rubric attribute's name as its own
 * field too, separate from `text` — a plain document chunk never has
 * this field at all, so it's the one place resolveCitation()/
 * renderQuoteMatch() in src/responseParser.js can tell "this verified
 * quote came from a rubric attribute, and here's its real name" apart
 * from an ordinary retrieved chunk, where only sourceFile/chunkIndex
 * (the rubric's own label and the attribute's position) are available
 * to show. Without it, a verified rubric-mode citation could only ever
 * read "[Test Rubric, chunk 0]" — technically correct, but "chunk 0"
 * means nothing to a person reading the result, where the attribute's
 * actual name does.
 *
 * `score` is always 1 — there is no real relevance ranking here, every
 * included attribute is handed over unconditionally every time, with
 * no topK cutoff the way hybridSearch() produces. This is a placeholder
 * only so code that happens to read `m.score` (e.g. the "retry against
 * the next retrieved band" feature's threshold check in index.js) sees
 * an ordinary number rather than undefined; that feature is separately
 * disabled outright whenever this function is in play, since there is
 * no "next band" to retry against — see index.js's own comment at that
 * call site.
 *
 * @param {{id?: string, label: string, attributes?: Array<{name: string, proposal: string, included?: boolean}>}} topic -
 *   as returned by getTopic() above — a real, hand-authored Rubric
 *   Control topic. (Nothing stops a caller from passing a synthetic
 *   Best Practices topic instead, but there is no reason to — that
 *   topic already plays the "thing being asked about" role elsewhere
 *   in the same run.)
 * @returns {Array<{id: string, sourceFile: string, chunkIndex: number, text: string, score: number, attributeName: string}>}
 */
function buildRubricMatches(topic) {
  const attributes = getIncludedAttributes(topic);
  return attributes.map((a, i) => ({
    id: `rubric:${topic.id || topic.label}:${i}`,
    sourceFile: topic.label,
    chunkIndex: i,
    text: `${a.name}: ${a.proposal}`,
    score: 1,
    attributeName: a.name,
  }));
}

module.exports = {
  loadTopics,
  saveTopics,
  listTopicSummaries,
  getTopic,
  getDefaultCompareInstruction,
  composeComparisonQuestion,
  composeRetrievalQuery,
  batchAttributes,
  isAttributeIncluded,
  getIncludedAttributes,
  buildRubricMatches,
  resolveInstructionText,
  HARDCODED_FALLBACK_COMPARE_INSTRUCTION,
};
