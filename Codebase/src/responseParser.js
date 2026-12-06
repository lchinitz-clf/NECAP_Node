/**
 * Best-effort parsing of a chat model's ideal-proposal comparison
 * answer into structured per-attribute records: { name, proposal,
 * resultText, category }. This is what feeds both the on-screen
 * per-attribute results table and the CSV export in the browser UI.
 *
 * IMPORTANT CAVEAT — read before trusting this for anything important:
 * nothing forces a local chat model to actually follow the
 * "<name>: <category> — <reason>" format asked for in
 * compareInstruction (see idealProposals.js / idealProposals.json).
 * Smaller/weaker models in particular have, in real use with this
 * app, sometimes echoed the instruction back, looped, or blended the
 * rubric text into their answer instead of following the format
 * cleanly. This parser is a heuristic on top of that unreliable
 * output, not a guarantee: a batch whose answer isn't one clean list
 * item per attribute (see splitIntoListItems() below — the primary
 * splitting strategy) AND whose attribute names the model didn't
 * repeat recognizably (splitByAttributeNames() — the fallback) can
 * still come back with an empty/inaccurate category. The raw answer
 * text is always shown on screen too (and included in each batch's
 * "batch-done" event) specifically so a low-confidence parse is never
 * the only place the actual answer lives — always spot-check the
 * per-attribute table against the raw text for anything you're about
 * to act on. Batching into smaller calls (see batchAttributes() in
 * idealProposals.js) makes this parser meaningfully more reliable,
 * since a 1-attribute batch has nothing else in its answer to
 * misattribute.
 *
 * A second, separate best-effort layer sits on top of the above: when
 * compareInstruction asks for a quote + citation
 * (`Quote: "..." [file, chunk N]`, or a model's own inline variant —
 * see extractQuotesAndCitations() below), each one found in an
 * already-isolated attribute's text is pulled out and resolveCitation()
 * looks up the REAL [file, chunk] it came from by searching for the
 * quote's actual text among this batch's retrieved chunks — never by
 * trusting whatever citation the model itself wrote next to it. Two
 * real failure modes made that trust unworkable: a small model
 * inventing a non-integer "chunk 6b" that doesn't exist, and a model
 * citing this app's own "PROPOSAL START"/"PROPOSAL END" prompt markers
 * as though they were a file name (both observed in practice — see
 * extractQuotesAndCitations()'s and resolveCitation()'s doc comments).
 * Searching by the quote's own content sidesteps both: whatever the
 * model calls its source, the displayed citation can only ever be a
 * chunk that genuinely contains the quoted words, or "not found" if it
 * doesn't appear anywhere.
 *
 * An attribute's answer isn't limited to a single quote — a "give a
 * detailed answer, then a verdict" instruction (see
 * HARDCODED_FALLBACK_COMPARE_INSTRUCTION in idealProposals.js)
 * routinely produces several supporting quotes for one attribute, and
 * every one of them is found, independently verified, and spliced back
 * into the displayed text in order (see spliceVerifiedQuotes() below),
 * not just the first. Text after the LAST quote+citation found is
 * still discarded, though, which fixes a related bug where a batch's
 * last attribute picked up unrelated rambling the model tacked on
 * after finishing its real answer (nothing else bounds the end of the
 * last attribute's segment — see splitByAttributeNames() below); that
 * landmark just moves to the last citation now instead of the only
 * one. Same philosophy as the rest of this file throughout: never
 * silently trust unreliable model output when it can instead be
 * checked, corrected from data, or clearly marked as unverified.
 *
 * That same philosophy is also why a model-reported "Matches" verdict
 * isn't always taken at face value: parseComparisonAnswer() below
 * downgrades it to "Unverified match" whenever none of that
 * attribute's own cited quotes actually verified against the
 * retrieved chunks (see hasVerifiedQuote() below). This is a decision
 * made by this app's own post-processing, never one the model is
 * asked to make itself — a model has no way to know in advance
 * whether ITS OWN quote will pass this verbatim check, so there is no
 * category word it could possibly pick for that. "Exceeds" is
 * deliberately left untouched by this downgrade (see VERDICT_ORDER's
 * doc comment below for why).
 *
 * A real, observed gap in all of the above: a model sometimes cites a
 * sentence of its OWN unquoted prose next to a bracketed citation —
 * `Create a program to support climate-smart food production... [Source:
 * plan.pdf, chunk 268]` — with no "Quote:" label and no quotation marks
 * anywhere, even when that sentence is, word for word, lifted straight
 * from the chunk it cites. extractQuotesAndCitations() below has a
 * fourth shape for exactly this: a bracketed citation with no quote
 * marks or label nearby gets the sentence immediately in front of it
 * (found by scanning backward to the nearest sentence boundary) tried as
 * an unmarked candidate quote, but ONLY surfaced at all when it actually
 * verifies — see that function's own doc comment for why an unverified
 * one is simply discarded rather than flagged, unlike the other three
 * shapes.
 */

// Checked longest/most-specific phrase first so e.g. "not addressed"
// isn't missed in favor of a shorter, later-listed word, and so a
// plural or minor variant ("matched", "exceeded") still counts.
const CATEGORY_PATTERNS = [
  { label: 'Not addressed', re: /not\s+(?:be\s+)?addressed/i },
  { label: 'Falls short', re: /falls?\s+short/i },
  { label: 'Exceeds', re: /exceeds?|exceeded/i },
  { label: 'Matches', re: /matche?s|matched/i },
];

// Tier 1 for findBestCategoryMatch() below: each CATEGORY_PATTERNS
// entry re-wrapped to require an explicit "Verdict" label directly
// introducing it -- the strongest signal available, since it's the
// model itself marking which word is the verdict rather than this
// code inferring it from where the word happens to sit in the text.
// Tolerates: markdown bold ("**Verdict:**") around the label and/or
// the category word, a colon or dash (or neither) between them, and
// a line break in place of that colon/dash -- a real model answer
// that prompted this (see findBestCategoryMatch()'s own doc comment)
// wrote `**Verdict:**\nNOT ADDRESSED`, label and word on separate
// lines, which a same-line-only pattern would have missed.
const VERDICT_LABEL_PATTERNS = CATEGORY_PATTERNS.map(({ label, re }) => ({
  label,
  re: new RegExp(`\\*{0,2}\\s*verdict\\s*\\*{0,2}\\s*[:\\-–—]?\\s*\\*{0,2}\\s*(?:${re.source})\\*{0,2}`, 'i'),
}));

// Tier 2 for findBestCategoryMatch() below: each CATEGORY_PATTERNS
// entry re-wrapped to require the ENTIRE line (ignoring markdown bold
// asterisks, a leading blockquote "&gt;" marker, and trailing
// punctuation/whitespace) be nothing but that one category phrase --
// a model that states its verdict as a bare standalone line without
// ever writing the word "Verdict" at all. The 'm' flag makes ^/$
// match at each line's own start/end rather than the whole string's.
const VERDICT_STANDALONE_LINE_PATTERNS = CATEGORY_PATTERNS.map(({ label, re }) => ({
  label,
  re: new RegExp(`^[ \\t>]*\\*{0,2}\\s*(?:${re.source})\\s*\\*{0,2}[ \\t.]*$`, 'im'),
}));

/**
 * Finds, across every pattern in `patterns`, whichever one's FIRST
 * match occurs earliest in `text` -- used for VERDICT_LABEL_PATTERNS
 * tier 1 in findBestCategoryMatch() below, where more than one
 * explicit "Verdict:" label in a single answer should be rare, and
 * the first one is the most trustworthy if it ever happens anyway
 * (matching this file's existing "discard rambling after the real
 * answer" posture -- see composeComparisonQuestion()'s own doc
 * comment in idealProposals.js for where that posture comes from).
 * @param {string} text
 * @param {Array<{label: string, re: RegExp}>} patterns
 * @returns {{label: string, index: number, matchedText: string}|null}
 */
function findEarliestMatch(text, patterns) {
  let best = null;
  for (const { label, re } of patterns) {
    const m = re.exec(text);
    if (m && (!best || m.index < best.index)) {
      best = { label, index: m.index, matchedText: m[0] };
    }
  }
  return best;
}

/**
 * Finds, across every pattern in `patterns`, whichever one's LAST
 * match occurs latest in `text` -- used for VERDICT_STANDALONE_LINE_PATTERNS
 * (tier 2) and the bare CATEGORY_PATTERNS fallback (tier 3) in
 * findBestCategoryMatch() below. Deliberately the opposite tie-break
 * from findEarliestMatch() above: compareInstruction (see
 * HARDCODED_FALLBACK_COMPARE_INSTRUCTION and composeComparisonQuestion()
 * in idealProposals.js) explicitly asks for "the full, direct answer
 * first... after your direct answer, give a verdict," so once there's
 * no explicit "Verdict:" label to go on, the real verdict is
 * structurally more likely to be the LAST occurrence of a category
 * word than the first -- unlike tier 1, where a second "Verdict:"
 * label is unusual enough that the first one is still the safer bet.
 * @param {string} text
 * @param {Array<{label: string, re: RegExp}>} patterns
 * @returns {{label: string, index: number, matchedText: string}|null}
 */
function findLatestMatch(text, patterns) {
  let best = null;
  for (const { label, re } of patterns) {
    // re.exec() alone only ever returns the FIRST match -- running it
    // with a 'g' flag added (if the pattern doesn't already have one)
    // and calling exec() in a loop until it returns null is the
    // standard way to walk every match and keep the last one.
    const globalRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    let m;
    let last = null;
    while ((m = globalRe.exec(text))) {
      last = m;
      // Guards against an infinite loop on a zero-length match, which
      // none of these patterns can actually produce -- cheap
      // insurance, not a case expected to trigger.
      if (m[0].length === 0) globalRe.lastIndex += 1;
    }
    if (last && (!best || last.index > best.index)) {
      best = { label, index: last.index, matchedText: last[0] };
    }
  }
  return best;
}

/**
 * Picks the one category match extractCategoryAndResult() below
 * should trust, out of however many of the four category words
 * (Not addressed / Falls short / Exceeds / Matches) show up anywhere
 * in `text`. Three tiers, tried in order, first one to find anything
 * wins:
 *
 *   1. An explicit "Verdict:" label (VERDICT_LABEL_PATTERNS) directly
 *      introducing the word -- the model marking its own verdict.
 *   2. The word sitting alone on its own line (VERDICT_STANDALONE_LINE_PATTERNS)
 *      -- a verdict stated without the word "Verdict" in front of it.
 *   3. The LAST occurrence of the word anywhere at all (bare
 *      CATEGORY_PATTERNS), even used as ordinary prose -- the final
 *      fallback for a model that free-forms its answer with neither
 *      of the above.
 *
 * This replaces what used to be a single, much simpler check: just
 * tier 3, and with the OPPOSITE tie-break (earliest occurrence wins,
 * not latest). That combination is what caused a real, confirmed
 * misgrading: an attribute's answer quoted source material reading
 * "...personnel cannot respond to emergencies when winds exceed
 * 60 mph..." early in a long "direct answer" section, which matched
 * the Exceeds pattern (bare "exceed", used as an ordinary verb) well
 * before the model's actual stated verdict, `**Verdict:**\nNOT
 * ADDRESSED`, later in the same answer -- "earliest wins" picked the
 * quoted sentence's incidental "exceed" over the real verdict purely
 * because of where it happened to sit in the text. Tiers 1-2 above
 * catch that case (and the common case generally) by looking for the
 * verdict specifically rather than scanning the whole answer
 * undifferentiated; tier 3 is only reached for a model that does
 * neither, and even then "latest wins" is the better default given
 * compareInstruction's own "answer first, verdict last" structure
 * (see findLatestMatch()'s own doc comment above for the full
 * reasoning, including the residual, much narrower risk it still
 * carries: trailing content AFTER a real verdict could still outrank
 * it the same way leading content used to).
 * @param {string} text
 * @returns {{label: string, index: number, matchedText: string}|null}
 */
function findBestCategoryMatch(text) {
  return (
    findEarliestMatch(text, VERDICT_LABEL_PATTERNS) ||
    findLatestMatch(text, VERDICT_STANDALONE_LINE_PATTERNS) ||
    findLatestMatch(text, CATEGORY_PATTERNS)
  );
}

/**
 * Finds an attribute name inside `text`, tolerating a common real-world
 * mismatch: a combined name built by joining several spreadsheet
 * columns with " - " (see excel_to_json.py's JOIN_SEPARATOR) is
 * frequently NOT echoed back with that exact separator — a model
 * asked to discuss "IF1 - Vulnerability and Risk Assessment -
 * Definitions" has, in practice, written "IF1: Vulnerability and Risk
 * Assessment - Definitions" instead (colon in place of just the FIRST
 * " - "). A plain case-insensitive substring search would miss that
 * entirely. This instead builds a regex from the name that accepts a
 * colon, dash, en dash, or em dash (with optional surrounding
 * whitespace) anywhere the stored name has " - ", while still
 * matching every other character literally.
 *
 * @param {string} haystack
 * @param {string} needle
 * @param {number} fromIndex
 * @returns {{index: number, length: number}|null}
 */
function findNameFlexible(haystack, needle, fromIndex) {
  if (!needle) return null;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/ - /g, '\\s*[:\\-–—]\\s*');
  const re = new RegExp(pattern, 'ig');
  re.lastIndex = fromIndex;
  const m = re.exec(haystack);
  return m ? { index: m.index, length: m[0].length } : null;
}

/**
 * Splits one batch's raw answer text into one chunk per list item.
 * Tried BEFORE name-based splitting (below) because it doesn't depend
 * on the model repeating an attribute's exact stored name at all,
 * which in practice it often doesn't — especially for a long or
 * combined name (e.g. "IF1 - Vulnerability and Risk Assessment -
 * Definitions" from a spreadsheet import), which real models tend to
 * paraphrase, abbreviate, or render with a different separator than
 * the one actually stored (a colon instead of the original " - ",
 * say — very common in practice).
 *
 * Recognizes three "item start" styles, in this priority order, and
 * uses whichever one is actually present:
 *   1. A literal bullet or number: "- ", "* ", "• ", "1.", "2)".
 *   2. A short label followed by a colon or dash near the start of
 *      the line — "IF1: ...", "Funding plan - ...", "1) Foo: ..." —
 *      the single most common way a local model marks "here's the
 *      next attribute" when it isn't using a real bullet character.
 *      Capped at 80 characters so an ordinary sentence that happens
 *      to contain a colon much later isn't mistaken for a label.
 *   3. Neither of the above shows up anywhere: every non-blank line
 *      is treated as its own item (one attribute per line, no
 *      markers at all).
 * Whichever style is detected, any text before the first recognized
 * item-start (a preamble sentence like "Here is my comparison:") is
 * discarded rather than counted as an item of its own, so it doesn't
 * throw off the count callers compare against attributes.length.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitIntoListItems(text) {
  const lines = text.split(/\r?\n/);
  const bulletRe = /^\s*(?:[-*•]|\d+[.)])\s+/;
  const labelLineRe = /^\s*[^\n:\-–—]{1,80}?\s*[:\-–—]\s/;

  let startRe = null;
  if (lines.some((l) => bulletRe.test(l))) {
    startRe = bulletRe;
  } else if (lines.some((l) => labelLineRe.test(l))) {
    startRe = labelLineRe;
  }

  const items = [];
  let current = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (startRe) {
      if (startRe.test(line)) {
        if (current !== null) items.push(current.trim());
        current = line;
      } else if (current !== null) {
        current += '\n' + line; // continuation of the current item
      }
      // else: text before the first recognized item start — discarded as preamble
    } else {
      // No recognizable item-start marker anywhere — assume one attribute per line.
      items.push(line.trim());
    }
  }
  if (startRe && current !== null) items.push(current.trim());
  return items;
}

/**
 * Splits one batch's raw answer text into a segment per attribute, by
 * finding where (if anywhere) each attribute's name is first
 * mentioned and slicing the text between consecutive mentions. This
 * only works as well as the model's own tendency to repeat each
 * attribute's name before discussing it — see the module-level
 * caveat above. An attribute whose name isn't found anywhere in the
 * text gets `null` back, which callers treat as "could not
 * automatically separate this attribute's portion of the answer."
 * Used as a fallback when splitIntoListItems() above doesn't produce
 * exactly one item per attribute.
 *
 * A batch of exactly one attribute short-circuits before any of that
 * name-position slicing runs: the whole answer has nothing else it
 * could possibly be about, so the whole text is safely that
 * attribute's segment (this is also the case batching down to 1
 * makes most reliable, per the module-level caveat). Running the
 * slicing logic anyway would be actively harmful here, not just
 * redundant: the model often echoes the attribute's name mid-sentence
 * as a quoted grammatical object (`The benchmark item "NAME"
 * involves...`) rather than as a leading label, and slicing to start
 * at that name's position discards everything before it, including
 * the sentence's own subject. With only one attribute there's no
 * second mention to bound against anyway, so skipping the slicing
 * loses nothing and avoids that failure mode entirely.
 *
 * @param {string} text
 * @param {Array<{name: string}>} attributes
 * @returns {Array<string|null>} parallel to `attributes`
 */
function splitByAttributeNames(text, attributes) {
  if (attributes.length === 1) {
    return [text.trim()];
  }

  const found = []; // { attrIndex, start }
  let searchFrom = 0;
  for (let i = 0; i < attributes.length; i++) {
    const name = attributes[i].name;
    const match = findNameFlexible(text, name, searchFrom);
    if (match) {
      found.push({ attrIndex: i, start: match.index });
      searchFrom = match.index + match.length;
    }
  }

  const segments = new Array(attributes.length).fill(null);
  const byStart = [...found].sort((a, b) => a.start - b.start);
  for (let j = 0; j < byStart.length; j++) {
    const { attrIndex, start } = byStart[j];
    const end = j + 1 < byStart.length ? byStart[j + 1].start : text.length;
    segments[attrIndex] = text.slice(start, end).trim();
  }

  return segments;
}

// A newer, unambiguous alternative to the whole three-tier guessing
// strategy above: an updated compare instruction can ask the model to
// wrap its verdict in literal <verdict>...</verdict> tags instead of
// just writing the bare word somewhere in its prose. extractCategoryAndResult()
// below tries this FIRST and only falls back to findBestCategoryMatch()'s
// heuristics when no tag is present, so a rubric topic/instruction that
// hasn't been updated to use tags yet keeps working exactly as before.
// Lazy-matches up to the FIRST literal closing tag rather than
// restricting the inner character class, so a stray "<" inside the
// verdict word itself (not expected in practice, but cheap to
// tolerate) can't break the match.
const VERDICT_TAG_RE = /<verdict>([\s\S]*?)<\/verdict>/i;

// The same newer, tag-based idea, for the optional rationale a compare
// instruction can ask the model to write (typically only for FALLS
// SHORT/EXCEEDS verdicts). Extracted and stripped out of an attribute's
// segment inside extractCategoryAndResult() below BEFORE
// spliceVerifiedQuotes() (see parseComparisonAnswer()) ever runs on the
// remaining resultText -- specifically so that function's own
// deliberate "discard everything after the last verified quote" rule
// (there to cut off a weaker model's post-answer rambling -- see its
// own doc comment) can never also discard a rationale the model was
// asked to write at the very end of its answer, which is exactly the
// bug this tag was introduced to fix. Matched and removed independently
// of VERDICT_TAG_RE above -- a segment could in principle carry one tag
// without the other -- rather than requiring both together.
const RATIONALE_TAG_RE = /<rationale>([\s\S]*?)<\/rationale>/i;

/**
 * Pulls the category word, the reasoning text, and (when present) a
 * separately-tagged rationale out of one attribute's segment. Strips a
 * leading repeat of the attribute's own name (and any bullet/dash
 * marker in front of it, plus a trailing quote mark if the model
 * wrapped that repeated name in quotes) first, so neither leaks into
 * `resultText`.
 *
 * @param {string|null} segment
 * @param {string} attributeName
 * @returns {{category: string, resultText: string, rationaleText: string}}
 *   `category` is one of "Exceeds"/"Matches"/"Falls short"/"Not
 *   addressed", or '' if no category word could be found at all (treat
 *   as unparsed, not as a real answer of "no category"). `rationaleText`
 *   is '' whenever the segment carried no <rationale> tag -- this never
 *   falls back to scraping prose for it, unlike `category`'s three-tier
 *   heuristic, since a rationale has no reliable un-tagged shape to look
 *   for in the first place.
 */
function extractCategoryAndResult(segment, attributeName) {
  if (!segment) return { category: '', resultText: '', rationaleText: '' };

  let text = segment.replace(/^[\s\-*•]+/, '').replace(/^\d+[.)]\s*/, '');
  // A repeated name counts as a leading label even with one opening
  // quote mark (straight " or curly “) directly in front of it and
  // nothing else — e.g. a segment that starts `"<name>" involves...`
  // with no subject/preamble before the quote at all. Without this,
  // the name-match-at-0 check just below would miss it (the quote
  // character, not the name, sits at index 0), leaving the name AND
  // its stray trailing quote stuck onto the front of resultText.
  const leadingQuote = text.match(/^["“]/);
  const searchFrom = leadingQuote ? leadingQuote[0].length : 0;
  const nameMatch = findNameFlexible(text, attributeName, searchFrom);
  if (nameMatch && nameMatch.index === searchFrom) {
    text = text.slice(nameMatch.index + nameMatch.length);
  }
  // Includes a trailing quote mark (straight " or curly closing ”) in
  // what gets stripped here, not just whitespace/colon/dash -- a real,
  // observed case: a model introducing its answer as `"<name>"
  // involves...`, or (for a MULTI-attribute batch) as `The benchmark
  // item "<name>" involves...` where splitByAttributeNames() above
  // slices that segment starting AT the matched name, not before it,
  // so "The benchmark item \"" was never part of this segment to begin
  // with. Either way, the matching CLOSING quote immediately after the
  // name is still sitting right here once the name itself is sliced off
  // just above. Left unstripped, it became a stray leading `"` on the
  // front of resultText -- e.g. `" involves conducting studies...` --
  // which then wasn't recognized as "leading junk" by anything
  // downstream either, so it rendered straight to the screen. Quoting
  // an attribute's own name back like this is a natural, common way for
  // a model to introduce its answer (more common here than in a plain
  // Rubric Control run, since a Best Practices benchmark entry's name
  // is often quotable, self-contained text rather than a short id/
  // label), so this is a real-world shape worth handling generically
  // rather than a one-off.
  //
  // Note that for a SINGLE-attribute batch, splitByAttributeNames()
  // never slices at all (it hands back the whole, unsliced text) --
  // see that function's own doc comment for why -- so a genuine
  // subject/preamble before a quoted name (`The benchmark item
  // "<name>" involves...`) is preserved rather than being mistaken for
  // a leading label: the name-match-at-`searchFrom` check above only
  // fires when the name is truly at the front (give or take one
  // opening quote), not merely present somewhere in the text.
  text = text.replace(/^[\s:\-–—"”]+/, '');

  // A multi-attribute batch's segment is sliced right up to (but not
  // including) the next attribute's name — see splitByAttributeNames()
  // above — which leaves that next entry's own leading bullet marker
  // ("\n- ", "\n* ", etc.) dangling on the end of THIS segment. Stripped
  // here rather than at slice time, since it only ever shows up at the
  // very end and is otherwise indistinguishable from a bullet marker
  // that's actually part of this segment's own text.
  const stripTrailingBulletArtifact = (s) => s.replace(/[\s\-*•]+$/, '').trim();

  // <rationale>/<verdict> tags (see their own doc comments above) are
  // pulled out and stripped from `text` FIRST, before any of the
  // heuristic category-finding below (or spliceVerifiedQuotes() back in
  // parseComparisonAnswer()) ever sees this segment, so neither can be
  // confused by or accidentally swallow either tag's content.
  let rationaleText = '';
  const rationaleTagMatch = text.match(RATIONALE_TAG_RE);
  if (rationaleTagMatch) {
    rationaleText = rationaleTagMatch[1].trim();
    text = text.slice(0, rationaleTagMatch.index) + text.slice(rationaleTagMatch.index + rationaleTagMatch[0].length);
  }

  const verdictTagMatch = text.match(VERDICT_TAG_RE);
  if (verdictTagMatch) {
    // A well-formed <verdict> tag is authoritative -- unlike a bare
    // category word found somewhere in free prose, there's no
    // ambiguity left to resolve, so this skips findBestCategoryMatch()'s
    // whole three-tier guessing strategy below entirely for this
    // attribute.
    const tagLabel = (CATEGORY_PATTERNS.find((c) => c.re.test(verdictTagMatch[1])) || {}).label || '';
    text = text.slice(0, verdictTagMatch.index) + text.slice(verdictTagMatch.index + verdictTagMatch[0].length);
    return { category: tagLabel, resultText: stripTrailingBulletArtifact(text), rationaleText };
  }

  // See findBestCategoryMatch()'s own doc comment for the three-tier
  // strategy this now runs (an explicit "Verdict:" label, then a
  // standalone verdict line, then -- only as a last resort -- the
  // latest bare occurrence of a category word anywhere in the text)
  // and the real misgrading it replaces a simpler, buggier check to
  // fix. Only reached when no <verdict> tag was found above.
  const best = findBestCategoryMatch(text);

  if (!best) {
    return { category: '', resultText: stripTrailingBulletArtifact(text), rationaleText };
  }

  // Whether to treat the category word as a clean "Category: reason"
  // or "Category — reason" LABEL — safe to cut everything up to and
  // including it, since whatever came before (an attribute name, a
  // bullet marker, however long) is just a repeated label, not
  // reasoning — is decided by what comes right AFTER it, not by how
  // much text came before it: a colon or dash immediately following
  // (allowing whitespace) is the actual signal of a label, regardless
  // of the label's own length. Without that separator, the category
  // word is most likely being used as an ordinary verb inside a
  // free-form sentence ("the plan exceeds expectations because...");
  // cutting there would silently discard reasoning that came before
  // it, which is worse than the mild redundancy of leaving the
  // category word inside resultText too.
  const afterRaw = text.slice(best.index + best.matchedText.length);
  const looksLikeLabel = /^\s*[:\-–—]/.test(afterRaw);

  let resultText;
  if (looksLikeLabel) {
    const afterCategory = stripTrailingBulletArtifact(afterRaw.replace(/^[\s:\-–—]+/, ''));
    // Falls back to the whole segment on the rare chance the category
    // word was the very last thing in the segment, so resultText is
    // never left empty just because there was nothing after it.
    resultText = afterCategory || stripTrailingBulletArtifact(text);
  } else {
    resultText = stripTrailingBulletArtifact(text);
  }

  return { category: best.label, resultText, rationaleText };
}

/**
 * Finds EVERY quote + citation attempt in one attribute's already-
 * isolated text (the output of extractCategoryAndResult() above), in
 * the order they appear — the citations compareInstruction asks for,
 * requested precisely so each one can be mechanically checked against
 * the actual chunk it claims to come from (see resolveCitation()
 * below) rather than just trusted outright.
 *
 * This used to stop at the first match, back when compareInstruction
 * asked for one terse "<category> — <reason>. Quote: ..." line per
 * attribute and nothing more. The current "give a detailed answer,
 * then a verdict" instruction (see HARDCODED_FALLBACK_COMPARE_INSTRUCTION
 * in idealProposals.js) routinely produces several sentences of
 * supporting detail per attribute, each with its own quote — so this
 * now keeps scanning forward and returns all of them, not just the
 * first.
 *
 * Recognizes three shapes per match, same as always:
 *   1. An explicit "Quote: "..." [file, chunk N]" label — the format
 *      compareInstruction actually asks for.
 *   2. No label at all: some models (observed in practice with a 3B
 *      model, not just a 1B one) skip "Quote:" entirely and just
 *      embed the verbatim phrase directly in their reasoning
 *      sentence, immediately followed by a bracketed citation — e.g.
 *      `Exceeds — "Develop a coordination strategy..." [Source: file,
 *      chunk 6b]`. Only treated as a quote+citation when the bracket
 *      immediately follows a quoted span (nothing but light
 *      punctuation/whitespace in between), so an ordinary quoted word
 *      inside a reasoning sentence that ISN'T followed by a citation
 *      is left alone rather than mistaken for one.
 *   3. Neither a label NOR quotation marks: a model has also been
 *      observed writing bare "none" (or "n/a"/"no quote") directly
 *      followed by a citation bracket and nothing else marking it as
 *      a quote placeholder — e.g. `Not addressed — none [Source:
 *      report.pdf, chunk 106]`. This is really the same "I have no
 *      quote to give" case pattern 1 already handles via its `(none|
 *      n/a|no quote)` alternative, just missing both the "Quote:"
 *      label and the quotes a model would normally wrap an actual
 *      quote in. Recognized as its own pattern (not folded into
 *      pattern 1, which requires the literal word "Quote") so this
 *      shows up as a clean, citation-free reason instead of leaving a
 *      dangling "none [...]" fragment sitting in resultText. Like
 *      pattern 2, the bracket must immediately follow (only light
 *      punctuation/whitespace in between), so an incidental "none"
 *      elsewhere in ordinary prose isn't mistaken for this
 *      placeholder.
 *
 * All three patterns are searched across the whole text (not just once
 * each), and where two patterns would match overlapping spans at the
 * same position — e.g. a labeled "Quote: "abc" [file, chunk 1]" also
 * satisfies the label-free inline shape starting a few characters
 * later, right at the quote mark — whichever one starts EARLIEST wins
 * and the later, overlapping one is skipped, same tie-break this
 * function always used, just applied at every position instead of
 * only the first.
 *
 * The claimed file name and chunk token on each match are captured
 * as-is and are NOT trusted as the real citation — see
 * resolveCitation() below, which looks up the true source by searching
 * for the quote's actual text among this batch's retrieved chunks
 * instead. That's because models have been observed citing things that
 * were never real sources at all: a non-integer "chunk 6b" (chunk
 * indices are always plain integers — see embedPipeline.js), or even
 * the prompt's own "PROPOSAL START"/"PROPOSAL END" section markers as
 * though they were a file name. Trusting the model's claimed citation
 * would surface either of those errors straight to the screen looking
 * exactly as authoritative as a real one; searching for the quote's
 * own text instead sidesteps the model's naming mistakes entirely and
 * can only ever point at a chunk that genuinely contains the words
 * quoted.
 *
 * @param {string} text
 * A fourth shape is layered on top of those three, unlike them in one
 * important way: it needs `matches` to even decide whether something
 * counts as a candidate at all, not just to verify one afterward. A
 * bracketed citation with no "Quote:" label and no quotation marks
 * anywhere nearby — just the model's own plain sentence immediately
 * followed by `[Source: file, chunk N]` — gets the text immediately in
 * front of the bracket tried as an unmarked quote, found by scanning
 * backward from the bracket to the nearest sentence boundary (a
 * period/!/? followed by whitespace-then-capital-letter, or a run of
 * newlines), stopping at whatever the three shapes above already
 * claimed so this can never steal text from a real quote or a
 * previously-found unmarked one. That candidate is checked against
 * `matches` via resolveCitation() RIGHT HERE, during extraction, and is
 * kept ONLY if it actually verifies — an unverified one is discarded
 * completely rather than returned as a new kind of "not found" match.
 * That asymmetry is deliberate: the model never claimed this sentence
 * was a quote in the first place, so a plain paraphrase that happens to
 * sit next to a citation bracket should stay looking like ordinary,
 * unflagged prose, not suddenly grow a verification warning it never
 * asked for. Only when the words genuinely do match the source verbatim
 * does it make sense to say anything about it at all. Tagged
 * `kind: 'unquoted'` (every other match's `kind` is implicit/unused by
 * callers) so renderQuoteMatch() below knows not to wrap it in
 * quotation marks the model never wrote.
 *
 * @param {string} text
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string}>} [matches] -
 *   this batch's own retrieved chunks. Only used by the fourth shape
 *   above (the first three need nothing but the text itself); omitting
 *   it simply skips that fourth shape entirely, same "no matches array
 *   -> nothing to verify" convention used throughout this file.
 * @returns {Array<{start: number, end: number, quote: string, claimedSourceFile: string|null, claimedChunkIndex: string|null, kind?: string}>}
 *   In text order. `quote` is '' for a "none"-shaped match — see
 *   spliceVerifiedQuotes() below for how callers should treat that
 *   (render nothing for it, but don't lose the surrounding prose).
 *   `claimedChunkIndex` is the raw captured token as a trimmed string
 *   (e.g. "6", or the bogus "6b" or "PROPOSAL START"), kept only as a
 *   tiebreaker in resolveCitation() below — never displayed directly.
 */
function pickCitationGroups(bracketSource, bracketChunk, parenSource, parenChunk) {
  // Each citation-matching alternative inside the regexes below carries
  // its own capture-group pair — only one pair is ever actually filled
  // per match (bracket or paren, never both), so this just picks
  // whichever side fired instead of repeating that "a || b" logic at
  // every call site.
  return {
    claimedSourceFile: bracketSource !== undefined ? (bracketSource ? bracketSource.trim() : null)
      : parenSource ? parenSource.trim() : null,
    claimedChunkIndex: bracketChunk !== undefined ? bracketChunk.trim()
      : parenChunk !== undefined ? parenChunk.trim() : null,
  };
}

function extractQuotesAndCitations(text, matches) {
  // "Quote" is followed by an optional colon, not a required one — a
  // model has been observed writing "Quote none" with no punctuation
  // at all (still unambiguous: only "Quote"/"Quote:" ever precedes the
  // quoted-text-or-none shape this looks for), and requiring the colon
  // would make that whole segment fall through unrecognized instead.
  // All three carry the "g" flag now (they didn't need one when only
  // the first match anywhere ever mattered) so exec() can be called
  // repeatedly to walk every match in the text.
  //
  // Each citation can be written either as "[file, chunk N]" or as
  // "(Source: file, chunk N)" — models have been observed doing both —
  // so every pattern below matches either bracket or paren form as an
  // explicit alternation (never a char class mixing the two kinds of
  // delimiter, which would also accept a mismatched "[...)" pair).
  //
  // For inlineRe/bareNoneRe (not labeledRe, which is already anchored
  // by the literal word "Quote" and doesn't need this), the gap between
  // the quote/placeholder and its citation is a bounded, lazy class
  // instead of the old strict "optional punctuation + whitespace" —
  // real responses sometimes put a whole clause (or even one short
  // extra sentence of commentary) between a quote and its citation,
  // and the citation at the end of that span almost always still
  // belongs to the quote. Excluding quote characters keeps it from
  // ever swallowing a different quoted span; excluding '.'/'!'/'?'
  // stops it at the next sentence that has its OWN terminating
  // punctuation ahead of the citation (a genuinely unrelated later
  // sentence) — note this only catches a boundary marked by a period
  // sitting inside the gap itself, not one consumed by the closing
  // quote mark of the quote just before it, so a short, unterminated
  // trailing clause/sentence is deliberately still bridged. The lazy
  // quantifier keeps already-adjacent citations matching exactly as
  // before, and the 120-char bound keeps the gap "short," not
  // unbounded.
  const citationGap = '[^.!?"“”]{0,120}?';
  const bracketCitation = '\\[\\s*(?:Source\\s*:\\s*)?([^,\\]]+?)\\s*,\\s*chunk\\s*([^\\]]+?)\\s*\\]';
  const parenCitation = '\\(\\s*(?:Source\\s*:\\s*)?([^,)]+?)\\s*,\\s*chunk\\s*([^)]+?)\\s*\\)';
  const labeledRe = new RegExp(
    `[\\s.;:—–-]*Quote\\s*:?\\s*(?:["“]([^"”]*)["”]|(none|n/a|no quote))\\s*(?:${bracketCitation}|${parenCitation})?`,
    'gi'
  );
  const inlineRe = new RegExp(`["“]([^"”]+)["”]${citationGap}(?:${bracketCitation}|${parenCitation})`, 'gi');
  const bareNoneRe = new RegExp(`(?:none|n/a|no quote)${citationGap}(?:${bracketCitation}|${parenCitation})`, 'gi');

  const raw = [];
  for (const { re, kind } of [
    { re: labeledRe, kind: 'labeled' },
    { re: inlineRe, kind: 'inline' },
    { re: bareNoneRe, kind: 'bareNone' },
  ]) {
    let m;
    while ((m = re.exec(text))) {
      raw.push({ m, kind, start: m.index, end: m.index + m[0].length });
      // Defensive only — none of these patterns can match an empty
      // string, so lastIndex always advances on its own, but a stuck
      // lastIndex would otherwise infinite-loop here.
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  raw.sort((a, b) => a.start - b.start);

  const results = [];
  let cursor = 0;
  for (const cand of raw) {
    if (cand.start < cursor) continue; // overlaps a match already kept at an earlier position — skip
    const { m, kind } = cand;
    let quote, claimedSourceFile, claimedChunkIndex;
    if (kind === 'labeled') {
      quote = (m[1] || '').trim();
      ({ claimedSourceFile, claimedChunkIndex } = pickCitationGroups(m[3], m[4], m[5], m[6]));
    } else if (kind === 'inline') {
      quote = (m[1] || '').trim();
      ({ claimedSourceFile, claimedChunkIndex } = pickCitationGroups(m[2], m[3], m[4], m[5]));
    } else {
      // bareNone: never has a quote to capture — "none" itself isn't
      // the quote text, it's the model saying there ISN'T one — so
      // quote stays '' just like the labeled "Quote: none" case does.
      quote = '';
      ({ claimedSourceFile, claimedChunkIndex } = pickCitationGroups(m[1], m[2], m[3], m[4]));
    }
    results.push({ start: cand.start, end: cand.end, quote, claimedSourceFile, claimedChunkIndex });
    cursor = cand.end;
  }

  // Fourth shape — see this function's own doc comment above for the
  // full reasoning. Skipped entirely without `matches`, since nothing
  // found here could ever be verified anyway.
  if (matches && matches.length > 0) {
    const citationBracketRe = new RegExp(`${bracketCitation}|${parenCitation}`, 'g');
    // Every interval already spoken for, kept in position order and
    // grown as unmarked candidates are confirmed below — this is what
    // stops this pass from (a) re-detecting a bracket that's already
    // part of one of the three real-quote shapes above, and (b) two
    // unmarked sentences in a row stealing each other's text when their
    // citation brackets sit close together.
    const claimed = results.map((r) => ({ start: r.start, end: r.end }));

    let bm;
    while ((bm = citationBracketRe.exec(text))) {
      const bStart = bm.index;
      const bEnd = bm.index + bm[0].length;
      if (claimed.some((c) => bStart >= c.start && bStart < c.end)) continue; // already part of a real match above

      // The nearest already-claimed interval ending at or before this
      // bracket — the backward scan below never crosses it, so it can
      // never swallow a prior quote's (or a prior unmarked sentence's)
      // own text into this one.
      let lowerBound = 0;
      for (const c of claimed) {
        if (c.end <= bStart && c.end > lowerBound) lowerBound = c.end;
      }

      const preceding = text.slice(lowerBound, bStart);
      // The rightmost sentence boundary in `preceding`: a period/!/?
      // followed by whitespace then a capital letter or opening quote
      // (so "$1.2M" or "U.S." mid-sentence isn't mistaken for a
      // sentence end), or any run of newlines (a new bullet/paragraph
      // always starts a new "sentence" here, no punctuation needed).
      const boundaryRe = /[.!?](?=\s+["“]?[A-Z])|\n+/g;
      let lastBoundaryEnd = 0;
      let bm2;
      while ((bm2 = boundaryRe.exec(preceding))) {
        lastBoundaryEnd = bm2.index + bm2[0].length;
      }

      const candidateRaw = preceding.slice(lastBoundaryEnd);
      // Strips a leading bullet/number marker and a short markdown-bold
      // label ("**Federal Funding Sources**: ") the same way
      // extractCategoryAndResult() and splitIntoListItems() above strip
      // the same kind of leading junk elsewhere in this file — a label
      // isn't part of the quoted sentence itself.
      const leadingJunkRe = /^[\s\-*•]*(?:\*{1,2}[^*\n]{1,80}?\*{1,2}\s*[:\-–—]?\s*)?/;
      const leadingJunk = candidateRaw.match(leadingJunkRe);
      const afterJunk = candidateRaw.slice(leadingJunk ? leadingJunk[0].length : 0);
      const leftTrimLen = afterJunk.length - afterJunk.replace(/^\s+/, '').length;
      const quote = afterJunk.trim();

      // Too short to trust as deliberate, substantial evidence rather
      // than an incidental fragment — same floor isSubstantialPiece()
      // below already applies to one piece of an ellipsis-split quote.
      if (!isSubstantialPiece(quote)) continue;
      // A stray quote character here means the backward scan likely
      // crossed into a real quoted span one of the three shapes above
      // should have caught on its own — bail rather than risk double-
      // counting or mangling it.
      if (/["“”]/.test(quote)) continue;

      const { claimedSourceFile, claimedChunkIndex } = pickCitationGroups(bm[1], bm[2], bm[3], bm[4]);
      const resolved = resolveCitation(quote, matches, claimedSourceFile, claimedChunkIndex);
      if (!resolved || !resolved.verified) continue; // never claimed as a quote — only ever surfaced when it actually checks out

      const start = lowerBound + lastBoundaryEnd + (leadingJunk ? leadingJunk[0].length : 0) + leftTrimLen;
      results.push({ start, end: bEnd, quote, claimedSourceFile, claimedChunkIndex, kind: 'unquoted' });
      claimed.push({ start, end: bEnd });
    }
    results.sort((a, b) => a.start - b.start);
  }

  return results;
}

/**
 * Renders one match from extractQuotesAndCitations() into display
 * text — the verified real citation (never the model's claimed one;
 * see resolveCitation()'s doc comment for why) plus a ✓/⚠ marker.
 * Returns '' for a "none"-shaped match (nothing to show), which
 * spliceVerifiedQuotes() below relies on to know when to skip one.
 *
 * A rubric-comparison run's verified quote always resolves to a
 * synthetic match carrying `attributeName` (see buildRubricMatches()
 * in src/idealProposals.js), and the citation reads that name instead
 * of a plain chunk number in that case — "[Test Rubric, chunk 0]"
 * tells a person reading the result nothing useful (0 is just that
 * attribute's position in the rubric's own list), where "[Test
 * Rubric — rubric item: "<name>"]" tells them exactly which rubric
 * item the quote actually matched. An ordinary document-chunk
 * citation never has `attributeName` at all, so it keeps the original
 * "[sourceFile, chunk N]" form unchanged.
 * @param {{quote: string, claimedSourceFile: string|null, claimedChunkIndex: string|null}} match
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string, attributeName?: string}>} [matches]
 * @returns {string}
 */
function renderQuoteMatch(match, matches) {
  if (!match.quote) return '';
  const resolved = resolveCitation(match.quote, matches, match.claimedSourceFile, match.claimedChunkIndex);

  if (match.kind === 'unquoted') {
    // extractQuotesAndCitations() only ever hands back an 'unquoted'
    // match once it has already confirmed it verifies — see that
    // function's own doc comment for why an unverified one is dropped
    // before it gets here rather than rendered as a new "not found"
    // warning. This re-checks rather than trusting that invariant
    // blindly, so a direct/test call on an unverified one still fails
    // safe (returns '') instead of mangling the caller's text.
    if (!resolved || !resolved.verified) return '';
    const citation = resolved.attributeName
      ? ` [${resolved.sourceFile} — rubric item: "${resolved.attributeName}"]`
      : ` [${resolved.sourceFile}, chunk ${resolved.chunkIndex}]`;
    // Deliberately NOT wrapped in quotation marks — the model never
    // wrote this as a quote, so adding quote marks here would make it
    // look like it did, which is confusing to debug against the raw
    // answer later. "matched verbatim in source" instead of "quote
    // verified" says plainly that this is the app's own finding, not
    // the model's claim.
    return `${match.quote}${citation} ✓ matched verbatim in source`;
  }

  const citation = resolved && resolved.verified
    ? (resolved.attributeName
      ? ` [${resolved.sourceFile} — rubric item: "${resolved.attributeName}"]`
      : ` [${resolved.sourceFile}, chunk ${resolved.chunkIndex}]`)
    : '';
  const verifyNote = resolved && resolved.verified ? ' ✓ quote verified'
    : resolved && resolved.verified === false ? ' ⚠ quote NOT found verbatim in any retrieved chunk'
    : '';
  return `"${match.quote}"${citation}${verifyNote}`;
}

/**
 * Splices every quote+citation match found in `text` (via
 * extractQuotesAndCitations() above) back into the display text, each
 * one replaced by its VERIFIED form (renderQuoteMatch()) rather than
 * left exactly as the model wrote it, with the prose around and
 * between them preserved so a multi-quote answer still reads as one
 * continuous piece of reasoning instead of a disconnected list of
 * citations. A "none"-shaped match contributes nothing of its own, but
 * the prose on either side of it is stitched together as if it had
 * never matched at all — a model saying "no quote for this part" for
 * one sentence shouldn't sever the sentences around it.
 *
 * Text after the LAST match is always dropped, same as the original
 * single-quote version — see extractQuotesAndCitations()'s doc comment
 * for why (a batch's last attribute has nothing else bounding the end
 * of its segment, so a model that rambles on after its real, cited
 * answer needs a landmark to cut at; the LAST citation is that
 * landmark now, same as the only citation used to be). If no match had
 * an actual quote at all (every one found was a "none"), the cutoff
 * falls back to right before the FIRST match — the same thing a lone
 * "none" always produced.
 *
 * When no quote-shaped match is found anywhere, `text` is returned
 * completely unchanged (no citation machinery was ever invoked, so
 * nothing here should second-guess the plain prose).
 *
 * @param {string} text
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string}>} [chunkMatches] -
 *   this batch's own retrieved chunks, passed straight through to
 *   resolveCitation() for each quote found.
 * @returns {string}
 */
function spliceVerifiedQuotes(text, chunkMatches) {
  const found = extractQuotesAndCitations(text, chunkMatches);
  if (found.length === 0) return text;

  let out = '';
  let pending = '';
  let cursor = 0;
  let renderedAny = false;

  for (const m of found) {
    pending += text.slice(cursor, m.start);
    const rendered = renderQuoteMatch(m, chunkMatches);
    if (rendered) {
      // For a SECOND-or-later quote, `pending` typically starts right
      // after the previous quote's "]" citation bracket, where the
      // model's own sentence-ending punctuation lands (". Additionally,
      // ..."). Stripped here rather than left in, since this function
      // supplies its own ". " separator between quotes right below —
      // without stripping, the two collide into a double "..  Foo"
      // artifact. The very first quote's leading text never has this
      // problem (nothing before it ends mid-citation), so this only
      // needs to apply once `out` is already non-empty.
      const between = (out ? pending.replace(/^[\s.,;:\-–—]+/, '') : pending).trim();
      out += out
        ? (between ? `. ${between} — ${rendered}` : ` — ${rendered}`)
        : (between ? `${between} — ${rendered}` : rendered);
      pending = '';
      renderedAny = true;
    }
    // A "none" match's own span is simply dropped (never added to
    // `pending`); whatever text came before it keeps accumulating in
    // `pending` for whichever real quote comes next.
    cursor = m.end;
  }

  if (!renderedAny) {
    // Every match found was a "none" placeholder — nothing to show but
    // citation attempts for quotes that don't exist, all discarded;
    // keep only what came before the first one, same as a lone "none"
    // always produced.
    return text.slice(0, found[0].start).trim();
  }

  return out;
}

/**
 * Verifies and re-renders every quote+citation found in a PLAIN
 * (non-comparison) Q&A answer, upgrading each one in place to its
 * verified form (renderQuoteMatch() — the real citation plus a ✓/⚠
 * marker) while leaving every other character of `text` exactly as
 * the model wrote it, including whatever comes after the LAST quote.
 *
 * This is deliberately NOT spliceVerifiedQuotes() above reused
 * as-is: that function drops everything after its last match on
 * purpose, because in the per-attribute comparison flow it's built
 * for, a model's own rambling past its last cited sentence has
 * nothing else bounding where that attribute's segment ends — the
 * last citation is the only landmark available. A plain Q&A answer
 * has no such problem: it's one answer, not a sequence of attribute
 * segments sharing one blob of text that needs splitting apart, so
 * there's no reason to ever discard any of it. This function trusts
 * the model's own length completely and only ever replaces a
 * quote-shaped span with its verified version — never removes
 * anything else, and never truncates.
 *
 * Used for the plain-question case in index.js's /query and
 * /query/stream (never for a rubric comparison batch, which verifies
 * quotes within its own already-isolated per-attribute text via
 * parseComparisonAnswer() -> spliceVerifiedQuotes() instead — the two
 * paths are independent, not alternate code paths for the same data).
 *
 * @param {string} text
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string}>} [chunkMatches] -
 *   this request's own retrieved chunks, passed straight through to
 *   resolveCitation() for each quote found.
 * @returns {string} `text` unchanged if no quote-shaped match is found
 *   anywhere in it (the common case for a question that didn't prompt
 *   for quotes, or a model that ignored the instruction).
 *
 * Every rendered quote is given its own blank-line-separated
 * paragraph, regardless of how much (if any) whitespace actually
 * separated it from the surrounding prose in the model's raw answer.
 * Without this, a quote can end up glued directly onto the sentence
 * before or after it with no space at all — either because
 * extractQuotesAndCitations()'s "Quote:"-label pattern absorbs the
 * punctuation/whitespace immediately in front of it (see that
 * function's leading char class, which swallows things like the ". "
 * before "Quote:" as part of the match itself, discarded once
 * renderQuoteMatch() renders only the quote+citation+verdict), or
 * because a model that skips the "Quote:" label and just drops a
 * quoted phrase inline (extractQuotesAndCitations()'s other two
 * fallback patterns) sometimes writes it with no separating space at
 * all. Forcing the same blank-line offset on every match, independent
 * of the source text's own spacing, fixes both cases the same way
 * instead of trying to detect and preserve whatever punctuation each
 * one happened to have.
 */
function verifyQuotesInPlace(text, chunkMatches) {
  const found = extractQuotesAndCitations(text, chunkMatches);
  if (found.length === 0) return text;

  let out = '';
  let cursor = 0;
  for (const m of found) {
    // Trailing whitespace is dropped here because the blank line added
    // below (when something is actually rendered) supplies its own —
    // keeping both would double up into three or four newlines.
    out += text.slice(cursor, m.start).replace(/\s+$/, '');
    // A "none"-shaped match renders to '' (see renderQuoteMatch()) —
    // same as spliceVerifiedQuotes() above, that drops just the
    // matched placeholder span itself (e.g. "Quote: none [Source: x,
    // chunk 3]"), not the prose around it, which stays exactly as
    // written on both sides, with no forced blank line of its own.
    const rendered = renderQuoteMatch(m, chunkMatches);
    if (rendered) out += (out ? '\n\n' : '') + rendered;
    cursor = m.end;
  }
  // Everything after the LAST match — kept in full, unlike
  // spliceVerifiedQuotes() — offset from the last rendered quote the
  // same way, after trimming off whatever leading blank lines the
  // source text already had there (so this doesn't stack on top of
  // the blank line just added above).
  const tail = text.slice(cursor).replace(/^\s+/, '');
  if (tail) out += (out ? '\n\n' : '') + tail;

  return out;
}

// Matches an ellipsis a model used to shorten a quote — "...", a
// spaced-out ". . .", the single Unicode "…" character, or any of
// those wrapped in brackets ("[...]"). The bracketed alternatives are
// tried FIRST in the alternation so a bracket is consumed as part of
// the same match as the dots inside it — otherwise splitting on just
// the inner "..." would leave stray "[" / "]" characters stuck onto
// the pieces on either side.
const ELLIPSIS_RE = /\[\s*(?:\.\s*){3,}\s*\]|\[\s*…\s*\]|(?:\.\s*){3,}|…/g;

/**
 * Splits a quote on any ellipsis it contains into the pieces on
 * either side, trimmed, with empty pieces dropped (a quote that
 * starts or ends with an ellipsis produces one). A quote with no
 * ellipsis at all comes back as a single-element array holding the
 * whole (trimmed) quote — the same shape either way, so callers don't
 * need to special-case "was there an ellipsis or not."
 * @param {string} quote
 * @returns {string[]}
 */
function splitQuoteOnEllipsis(quote) {
  return quote
    .split(ELLIPSIS_RE)
    .map((p) => p.trim())
    .filter(Boolean);
}

// A floor below which a single piece of an ellipsis-shortened quote
// is too short to trust as real, distinguishing evidence on its own —
// see chunkContainsOrderedPieces()'s doc comment for why this only
// applies to a MULTI-piece (ellipsis) quote, never a plain one.
function isSubstantialPiece(piece) {
  const words = piece.split(/\s+/).filter(Boolean);
  return words.length >= 4 || piece.length >= 15;
}

/**
 * Checks whether every one of `pieces` appears in `haystack`, in that
 * same order, with each piece's match starting no earlier than where
 * the previous one's match ended (never overlapping, never out of
 * order). This is the piece-based generalization of a plain substring
 * search: for an ordinary quote (a single piece, no ellipsis), it
 * reduces to exactly that — one `indexOf` call, same as before.
 *
 * The ORDER requirement specifically is what keeps this from being too
 * permissive once a quote is broken into pieces: checking only that
 * each piece appears SOMEWHERE in the chunk (regardless of position)
 * would let a fabricated quote stitched from unrelated fragments
 * scattered across the chunk — in reverse order, or from opposite ends
 * of a long chunk — come back "verified," which isn't what an
 * ellipsis is supposed to represent (a shortened but still faithful,
 * contiguous excerpt). Requiring pieces to appear in the chunk's own
 * order, without overlapping, is a much closer match to that intent.
 * @param {string} haystack - already normalized (see resolveCitation())
 * @param {string[]} pieces - already normalized, in quote order
 * @returns {boolean}
 */
function chunkContainsOrderedPieces(haystack, pieces) {
  let searchFrom = 0;
  for (const piece of pieces) {
    const idx = haystack.indexOf(piece, searchFrom);
    if (idx === -1) return false;
    searchFrom = idx + piece.length;
  }
  return true;
}

/**
 * Determines the REAL citation for an extracted quote by searching
 * for its actual text among this batch's retrieved chunks, rather
 * than trusting whatever file/chunk the model claimed — see
 * extractQuotesAndCitations() above for the failure modes (hallucinated
 * "chunk 6b", or a prompt marker like "PROPOSAL START" cited as if it
 * were a file name) that made trusting the model's own citation
 * unreliable enough to abandon entirely. A quote's real source is
 * unambiguous as long as its exact wording only appears in one place,
 * which is true of ordinary prose almost all the time.
 *
 * Handles a quote a model has shortened with an ellipsis ("Develop a
 * coordination strategy ... to pursue federal funding") the same way:
 * split on the ellipsis (splitQuoteOnEllipsis()), require each
 * resulting piece to appear in the SAME chunk in the SAME order
 * (chunkContainsOrderedPieces()) rather than requiring the literal
 * shortened string to appear verbatim, which it by definition never
 * will once words have been omitted from the middle. This was a real,
 * observed gap: a genuinely accurate, verbatim-on-both-sides quote was
 * coming back "not found" purely because the model — reasonably —
 * shortened a long passage rather than quoting it in full. A single
 * short/trivial piece (see isSubstantialPiece()) is dropped rather
 * than required, so an ellipsis next to a throwaway word like "the"
 * doesn't demand an exact position for it; this floor is skipped
 * entirely for a plain, non-ellipsis quote, so an ordinary short
 * quote is never newly rejected just for being short — only pieces
 * created by SPLITTING an ellipsis are ever held to it.
 *
 * @param {string} quote
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string}>} matches -
 *   this batch's own retrieved chunks (with full text — the same
 *   array index.js already has in hand from search(), before
 *   sourcesSummary() strips text out for the API response).
 * @param {string|null} [claimedSourceFile] - only used to break a tie
 *   when the same quoted text happens to appear in more than one
 *   retrieved chunk.
 * @param {string|null} [claimedChunkIndex]
 * @returns {{verified: true, sourceFile: string, chunkIndex: number, attributeName: string|undefined}|{verified: false}|null}
 *   null if there was no quote to check at all (the model wrote
 *   "none," or nothing matched the quote format); `{verified: false}`
 *   if a quote was given but its text doesn't appear verbatim in any
 *   retrieved chunk (fabricated or paraphrased); otherwise the real
 *   [sourceFile, chunkIndex] the quote actually came from, plus
 *   `attributeName` carried straight through from the matched record
 *   when it has one (only a rubric-comparison run's synthetic matches
 *   do — see buildRubricMatches() in src/idealProposals.js — so this
 *   is `undefined` for every ordinary retrieved-chunk citation).
 */
/**
 * The exact normalization resolveCitation() below uses to decide
 * whether a model's quoted text and a chunk's stored text "match".
 * Exported so other features that want the SAME "does this text
 * appear in this chunk, loosely" check — e.g. the Documents tab's
 * chunk-text filter in store.js — reuse this one definition rather
 * than re-implementing (and risking drifting from) these same rules.
 *
 * Case-insensitive, whitespace-blind, and punctuation-blind, with one
 * deliberate exception for punctuation touching a digit. In order:
 *
 * 1. Whitespace-BLIND: every whitespace character (space, tab,
 *    newline) is stripped out entirely, not just collapsed, so two
 *    strings that agree on every non-whitespace character but
 *    disagree on exactly where the whitespace falls are treated as
 *    identical. This exists because of a real, repeatedly observed
 *    PDF-extraction artifact: pdf-parse occasionally inserts a stray
 *    space in the middle of an ordinary word, with no relation to
 *    hyphenation or line wrapping at all — confirmed against real
 *    chunk text as "Long-te rm" (for "Long-term"), "Ic e" (for "Ice"),
 *    "re al-ti me" (for "real-time"), "re ly" (for "rely"), and
 *    "st orm" (for "storm"), all from the same single retrieved
 *    chunk. A model quoting the same passage naturally writes the
 *    word the normal way, with no stray space, since that's how the
 *    word actually reads — so what should be an exact, verbatim quote
 *    was instead coming back "NOT found verbatim in any retrieved
 *    chunk" purely because of where pdf-parse happened to split a
 *    word, not because of anything wrong with the quote.
 *
 * 2. "[Context: ...]" marker stripping: also strips any synthesized
 *    "[Context: ...]" line chunker.js may have inserted INSIDE the
 *    chunk's own text (see addContextLineIfNeeded() there) — a real,
 *    observed case: a single source block too long to fit in one
 *    chunk gets split (wordSplit() in chunker.js, or an unmerged
 *    mid-sentence line wrap — see looksLikeContinuation()'s doc
 *    comment in structuredText.js) with the cut landing mid-sentence,
 *    and the new chunk opened by that split gets its own context line
 *    prepended ahead of the sentence's remainder, since nothing about
 *    where a block happens to get cut tells addContextLineIfNeeded()
 *    it's splitting a sentence rather than starting a new one. The
 *    result is a chunk whose literal text reads "...continue to
 *    keep\n\n[Context: Energy Strategy (CES)]\n\npace with
 *    adopting..." — a completely genuine, contiguous sentence in the
 *    source document, but with this synthesized line's characters
 *    physically sitting in the middle of it, which defeated verbatim
 *    matching even with whitespace already stripped (the bracketed
 *    text itself survives whitespace-only stripping; this is a
 *    second, separate artifact on top of that one). This step runs
 *    BEFORE the punctuation stripping below, while "[", "]" and ":"
 *    are still literal characters the regex can match — reversing the
 *    order would destroy the very markers this step looks for.
 *
 * 3. Punctuation- and symbol-BLIND, except when touching a digit: strips
 *    Unicode punctuation (\p{P} — commas, periods, colons, quotes,
 *    parens, hyphens, bullets like "•") and symbol characters (\p{S} —
 *    currency signs, other bullet glyphs PDFs use such as "▪"/"◦"),
 *    but ONLY when that character is not immediately adjacent to a
 *    digit on either side. Covers two more real, observed gaps beyond
 *    the whitespace case above:
 *      - Smart/curly quotes vs. straight ones: source PDFs commonly
 *        use a typographic apostrophe (’, U+2019) or curly quotes
 *        (“ ”), while a model reproducing a quote typically retypes
 *        it with a plain ASCII ' or ". A single such character,
 *        anywhere in an otherwise-perfect quote, used to fail the
 *        whole match.
 *      - Bulleted list items rendered as comma-joined prose: a model
 *        asked to quote a bulleted list commonly reproduces every
 *        word in order but swaps each "• " list-item boundary for an
 *        ordinary ", " the way prose would read — still a genuinely
 *        verbatim, word-for-word excerpt (optionally truncated early,
 *        which doesn't itself hurt matching), just restructured
 *        punctuation at each boundary. Hyphens fold into this same
 *        general rule rather than being a separate always-strip case
 *        as before — mechanically the same fix as the line-wrap
 *        hyphen case this replaces ("...up to 18 sto- ries tall."
 *        reading as "sto-ries" one character off from "stories"),
 *        just generalized to any punctuation mark, not only "-".
 *    The digit exception exists because, unlike ordinary words,
 *    punctuation around digits is often load-bearing for which real
 *    number it is: stripping it unconditionally would make "$2,800"
 *    and "$28.00" (or "Action 2.02" and "202") normalize to the same
 *    digit string, even though they're different figures/identifiers.
 *    That would make the matcher confirm a quote that cites a
 *    DIFFERENT number as "✓ verified" against a chunk's real one — a
 *    false positive strictly worse than today's "⚠ not found", since
 *    it actively tells a reviewer a wrong number can be trusted. The
 *    exception is applied via a single character's immediate left/right
 *    neighbor, not "sandwiched between digits ignoring whitespace", so
 *    on the rare edge case where that's ambiguous (e.g. a sentence
 *    ending right before a number, "page 2. 5 counties...") it leans
 *    toward KEEPING the punctuation rather than stripping it — the
 *    same safe-by-default direction as the digit exception itself.
 *
 *    That same digit exception reopens exactly the smart-quote gap
 *    point 3 above otherwise closes, for the one case where the
 *    typographic character sits directly against a digit — e.g. a
 *    measurement like "50’ width" (curly apostrophe, as a PDF
 *    commonly has it) vs. a model's own "50' width" (plain ASCII, as
 *    a model always writes it): both survive this step un-stripped
 *    (protected by the digit exception above), but as two genuinely
 *    different characters, so they still failed to match each other
 *    even though neither one gets removed. Fixed by canonicalizing
 *    typographic apostrophe/quote/prime variants (’‘ʼ´′ -> '; “”″ -> ")
 *    to their plain ASCII equivalents BEFORE the digit-aware stripping
 *    runs, so whichever form a digit-adjacent mark survives as, both
 *    sides of any comparison have already reduced it to the same one
 *    canonical character — this doesn't touch the digit exception's
 *    own protection for actually-meaningful digit-adjacent punctuation
 *    (the "$2,800" vs "$28.00" case above), only the STYLE of a quote
 *    mark that happens to sit next to a number.
 *
 * Known false-positive risk, accepted deliberately for 1 and 3 (same
 * tradeoff class as looksLikeContinuation() in structuredText.js):
 * because whitespace and most punctuation no longer mark a boundary at
 * all once stripped, a FABRICATED quote formed by jamming together
 * text that was never adjacent in the chunk (e.g. writing "catfish"
 * when the chunk actually has "...the cat. Fish...") could in
 * principle be misreported as verified. This is judged far less likely
 * in practice than the genuine extraction artifacts above, and the
 * digit exception specifically closes off the one sub-case
 * (numbers/identifiers) where this risk was judged too costly to
 * accept — see the reasoning above.
 */
function normalizeForQuoteMatch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\[context:[^\]\n]*\]/g, '')
    // Typographic apostrophe/quote/prime variants -> plain ASCII,
    // BEFORE the digit-aware stripping below -- see this function's
    // own doc comment above for exactly why this has to run first
    // (the digit exception otherwise lets a curly and a straight
    // version of the same mark survive as two different characters
    // whenever one sits right next to a digit, e.g. a measurement
    // like "50' width").
    .replace(/[‘’ʼ´′]/g, "'")
    .replace(/[“”″]/g, '"')
    .replace(/(?<!\d)[\p{P}\p{S}](?!\d)/gu, '')
    .replace(/\s+/g, '');
}

function resolveCitation(quote, matches, claimedSourceFile, claimedChunkIndex) {
  if (!quote || !matches || matches.length === 0) return null;

  // See normalizeForQuoteMatch()'s doc comment above for exactly what
  // "matches" means here: case-insensitive, whitespace-blind, and
  // punctuation-blind except around digits.
  const normalize = normalizeForQuoteMatch;

  const rawPieces = splitQuoteOnEllipsis(quote);
  if (rawPieces.length === 0) return null; // e.g. the "quote" was just an ellipsis with nothing else

  // The length floor only kicks in once there's actually more than one
  // piece to require (i.e. the model used an ellipsis) — see
  // chunkContainsOrderedPieces()'s doc comment above for why a plain,
  // single-piece quote is never filtered by length at all, same as
  // before this change.
  const requiredPieces = rawPieces.length > 1 ? rawPieces.filter(isSubstantialPiece) : rawPieces;
  if (requiredPieces.length === 0) return { verified: false }; // every piece was too trivial to trust

  const normalizedPieces = requiredPieces.map(normalize);

  const candidates = matches.filter((m) => chunkContainsOrderedPieces(normalize(m.text), normalizedPieces));
  if (candidates.length === 0) return { verified: false };

  const claimed = claimedSourceFile != null && claimedChunkIndex != null
    ? candidates.find((m) => m.sourceFile === claimedSourceFile && Number(m.chunkIndex) === Number(claimedChunkIndex))
    : null;
  const chosen = claimed || candidates[0];

  return { verified: true, sourceFile: chosen.sourceFile, chunkIndex: chosen.chunkIndex, attributeName: chosen.attributeName };
}

/**
 * Decides whether at least one quote+citation found in `text` (see
 * extractQuotesAndCitations() above) actually verified against
 * `matches` — i.e. resolveCitation() confirmed it genuinely appears,
 * verbatim, in one of this batch's own retrieved chunks. This is the
 * sole input to parseComparisonAnswer()'s "Matches" ->
 * "Unverified match" downgrade below: a category of "Matches" is kept
 * as-is as long as EVEN ONE of possibly several cited quotes checks
 * out, exactly mirroring how a person skimming a multi-quote answer
 * would judge it — one solid piece of verified evidence is enough,
 * regardless of how many other quotes alongside it turned out
 * fabricated, paraphrased, or simply absent. "Even one" now also
 * covers extractQuotesAndCitations()'s fourth shape — a verbatim
 * sentence cited WITHOUT quote marks or a "Quote:" label — since that
 * function only ever returns one of those already confirmed to verify
 * (passing `matches` through here is what turns that shape on at all;
 * see its own doc comment).
 *
 * Must be called on the RAW segment text, before spliceVerifiedQuotes()
 * has replaced each raw quote span with its already-rendered ✓/⚠ form
 * — once rendered, the original quote text needed to re-run
 * resolveCitation() is gone (replaced with e.g. `"..."
 * [file, chunk 3] ✓ quote verified`, which extractQuotesAndCitations()
 * was never meant to parse back out again).
 *
 * A "none"-shaped match (quote === '', i.e. the model explicitly said
 * it had no quote for this point) never counts either way — that's
 * the model declining to offer evidence, not evidence that failed a
 * check, so it's simply skipped here exactly like
 * extractQuotesAndCitations()'s other callers skip it.
 *
 * @param {string} text - an attribute's isolated, pre-splice segment text
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string}>} [matches] -
 *   this batch's own retrieved chunks. Omitting this (e.g. an isolated
 *   unit test with nothing to verify against) makes every quote come
 *   back unverifiable, same as resolveCitation() itself treats a
 *   missing `matches` array.
 * @returns {boolean}
 */
function hasVerifiedQuote(text, matches) {
  const found = extractQuotesAndCitations(text, matches);
  return found.some((m) => {
    if (!m.quote) return false;
    const resolved = resolveCitation(m.quote, matches, m.claimedSourceFile, m.claimedChunkIndex);
    return !!(resolved && resolved.verified);
  });
}

/**
 * A second, more permissive fallback check for parseComparisonAnswer()'s
 * "Matches" -> "Unverified match" downgrade, tried only once
 * hasVerifiedQuote() above has already found nothing: scans EVERY
 * double/curly-quoted span in `text` on its own, regardless of whether
 * a citation (a "Quote:" label, or a trailing [file, chunk N]/
 * (Source: file, chunk N)) follows it at all, and checks each one
 * directly against `matches` via resolveCitation().
 *
 * This exists because compareInstruction asks the model to cite each
 * quoted phrase individually, but a model isn't always disciplined
 * about actually doing that for every quote in a long, multi-bullet
 * answer -- observed case: half a dozen short, genuinely verbatim
 * quotes, none carrying its own citation, with the whole batch's
 * retrieved chunks only ever listed once at the very end (the
 * aggregate Sources chips, built from `batch.sources`, which has
 * nothing to do with parsing the model's own prose at all). Without
 * this, hasVerifiedQuote() has no candidate to even attempt checking
 * in that shape -- extractQuotesAndCitations() requires a citation
 * attempt right next to a quote before it registers as a candidate at
 * all -- so a "Matches" verdict backed by real, verbatim evidence gets
 * needlessly downgraded for what is really a citation-formatting lapse,
 * not an evidence-quality one. Deliberately NOT folded into
 * extractQuotesAndCitations()/hasVerifiedQuote() themselves, and never
 * fed into spliceVerifiedQuotes()/renderQuoteMatch() -- the ✓/⚠
 * markup spliced into displayed resultText still only ever marks up a
 * quote that came with its own citation attempt, so that meaning is
 * unchanged; this function only ever feeds the one yes/no "does this
 * verdict deserve to stay Matches" decision.
 *
 * Same "even one is enough" standard as hasVerifiedQuote() -- a single
 * quote that checks out is treated as sufficient evidence for the
 * whole verdict, regardless of how many neighboring quotes in the same
 * answer go unverified.
 *
 * @param {string} text - an attribute's isolated, pre-splice segment text
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string}>} [matches]
 *   this batch's own retrieved chunks. Omitting this (or passing an
 *   empty array) always returns false, same as resolveCitation() itself
 *   treats a missing `matches`.
 * @returns {boolean}
 */
function hasAnyVerbatimQuote(text, matches) {
  if (!matches || matches.length === 0) return false;
  const quoteRe = /["“]([^"”]+)["”]/g;
  let m;
  while ((m = quoteRe.exec(text))) {
    const quote = m[1].trim();
    if (!isSubstantialPiece(quote)) continue;
    const resolved = resolveCitation(quote, matches);
    if (resolved && resolved.verified) return true;
  }
  return false;
}

/**
 * Parses one batch's chat answer into a structured record per
 * attribute in that batch — the input to both the on-screen
 * per-attribute table and the CSV export in the browser UI. Always
 * returns exactly one record per attribute passed in, in the same
 * order. `category` comes back empty ('') when parsing that
 * attribute's portion of the text failed — see the module-level
 * caveat — but `resultText` is never left blank in that case: it
 * falls back to this batch's ENTIRE raw answer text, so an unparsed
 * row still carries the real answer for someone to read (in the
 * on-screen table and in the CSV's "LLM result" column) instead of a
 * silent gap. An empty `category` is what marks a row as this
 * fallback rather than a normal one-attribute answer.
 *
 * When one or more quote + citations were requested and successfully
 * parsed (see extractQuotesAndCitations() and spliceVerifiedQuotes()
 * above), each is folded back into `resultText` in place as a
 * `"quote" [file, chunk N]` segment, suffixed with a checkmark or
 * warning depending on resolveCitation()'s outcome against `matches`
 * (✓ quote verified / ⚠ quote NOT found verbatim in any retrieved
 * chunk) — so the on-screen table and the CSV export both surface the
 * verification result for every quote without either one needing its
 * own new column or field; `resultText` stays a single plain string
 * throughout.
 *
 * @param {string} answerText - the chat model's raw answer for this batch
 * @param {Array<{name: string, proposal: string}>} attributes - the
 *   attributes that were actually asked about in this batch (i.e. one
 *   element of batchAttributes()'s return value)
 * @param {Array<{sourceFile: string, chunkIndex: number, text: string}>} [matches] -
 *   this batch's own retrieved chunks, for verifyQuote() above. Optional:
 *   omit to still extract and display a quote/citation without
 *   verifying it (e.g. in an isolated unit test with no real matches
 *   to check against) — the ✓/⚠ suffix is simply left off in that case.
 * `rationaleText` is '' unless the attribute's own segment carried an
 * explicit <rationale>...</rationale> tag (see RATIONALE_TAG_RE and
 * extractCategoryAndResult() above) -- a plain-prose rationale with no
 * tag is not extracted separately and simply stays wherever it already
 * sits inside `resultText` (or gets discarded by spliceVerifiedQuotes()'s
 * existing trailing-rambling rule, exactly as before this field existed).
 *
 * @returns {Array<{name: string, proposal: string, resultText: string, category: string, rationaleText: string}>}
 */
function parseComparisonAnswer(answerText, attributes, matches) {
  const text = answerText || '';
  let segments;

  // Preferred strategy: one list item per attribute, in the same
  // order they were asked about — this is the common shape for a
  // model following compareInstruction's "note each attribute"
  // request, and unlike name-matching below, doesn't depend on the
  // model repeating any attribute's exact stored name. Only trusted
  // when the item count lines up exactly with the attribute count;
  // otherwise there's no reliable way to know which item is which.
  const listItems = attributes.length > 1 ? splitIntoListItems(text) : [];
  if (listItems.length === attributes.length) {
    segments = listItems;
  } else {
    segments = splitByAttributeNames(text, attributes);
    if (attributes.length === 1 && segments[0] === null) {
      segments[0] = text.trim();
    }
  }

  return attributes.map((attr, i) => {
    let { category, resultText, rationaleText } = extractCategoryAndResult(segments[i], attr.name);
    if (!category && !resultText.trim()) {
      // Nothing could be isolated or categorized for this attribute at
      // all (segments[i] was null and there was no whole-text fallback
      // to fall back to) — rather than leave the row blank, hand over
      // the complete batch answer so the row is still useful, just
      // clearly unparsed.
      resultText = text.trim();
    }

    // A "Matches" verdict only keeps that name if at least one of its
    // own cited quotes actually verifies (see hasVerifiedQuote()'s doc
    // comment above for exactly what counts) — otherwise it's
    // downgraded to "Unverified match" rather than left looking
    // identical to a fully-evidenced match. This MUST run on the raw,
    // pre-splice `resultText` (spliceVerifiedQuotes() below replaces
    // each quote span with its already-rendered ✓/⚠ form, which
    // hasVerifiedQuote()'s own extractQuotesAndCitations() call can no
    // longer parse back out). "Exceeds" is deliberately left alone —
    // see VERDICT_ORDER's doc comment below.
    // See hasAnyVerbatimQuote()'s own doc comment above for why this
    // fallback exists: hasVerifiedQuote() only ever looks at quotes
    // the model bothered to cite individually, and a model doesn't
    // always do that for every quote in a long answer. Only tried once
    // hasVerifiedQuote() has already come up empty -- a real citation
    // attempt (verified or not) is always the stronger signal when one
    // exists at all.
    if (category === 'Matches' && !hasVerifiedQuote(resultText, matches) && !hasAnyVerbatimQuote(resultText, matches)) {
      category = 'Unverified match';
    }

    // Finds every quote+citation in this attribute's text (not just
    // the first — see spliceVerifiedQuotes()'s doc comment), verifies
    // each one against this batch's actual retrieved chunks, and
    // splices the verified forms back into place. The displayed
    // citation for each quote is always the REAL one resolveCitation()
    // found by searching for the quote's actual text — never whatever
    // file/chunk the model itself claimed. When a quote can't be found
    // anywhere in this batch's retrieved chunks at all, no citation is
    // shown for it, since fabricating one from the model's own
    // unreliable claim would be worse than showing none.
    const finalResultText = spliceVerifiedQuotes(resultText, matches);

    return {
      name: attr.name,
      proposal: attr.proposal,
      resultText: finalResultText,
      category,
      rationaleText,
    };
  });
}

// Every verdict this app can produce, worst to best, with '' (no
// verdict the parser could find at all -- see parseComparisonAnswer()'s
// own doc comment on an empty `category`) as the worst rung rather than
// a separate special case. This is the ONE authoritative ordering the
// "retry against the next batch of retrieved chunks" feature (see
// maybeRetryWithNextBand() in index.js) compares against -- both
// RETRY_TRIGGER_VERDICTS and mergeRetryRecord() below are built on it,
// so there's a single place that says which verdict outranks which, not
// one notion of "better" re-derived per caller.
//
// Only four of these five come straight out of the model's own
// vocabulary via CATEGORY_PATTERNS above. "Unverified match" is never
// one the model picks itself -- it's a downgrade parseComparisonAnswer()
// applies on top of a model-reported "Matches" whenever none of that
// attribute's cited quotes actually verified (see hasVerifiedQuote()'s
// and parseComparisonAnswer()'s doc comments). It's ranked directly
// below "Matches" and above "Falls short": the material itself was
// still judged a genuine match, just one this app couldn't independently
// back up with a verified quote, which is strictly more than a
// "Falls short" (a judged PARTIAL match) ever claims, but a real step
// short of a "Matches" this app could actually confirm. "Exceeds" is
// deliberately never subject to this same downgrade -- it is reserved,
// unconditionally, for when the model judged the material to go beyond
// what was asked, which this downgrade has no bearing on either way.
const VERDICT_ORDER = ['', 'Not addressed', 'Falls short', 'Unverified match', 'Matches', 'Exceeds'];

/**
 * @param {string} category - '' for an unparsed result, otherwise one
 *   of VERDICT_ORDER's other entries.
 * @returns {number} that verdict's rank, 0 (worst) upward. An
 *   unrecognized string (shouldn't happen -- category always comes
 *   from the same fixed vocabulary parseComparisonAnswer() produces)
 *   is treated as rank 0 rather than thrown on, same treatment as ''.
 */
function verdictRank(category) {
  const idx = VERDICT_ORDER.indexOf(category || '');
  return idx === -1 ? 0 : idx;
}

// Which verdict(s) are currently eligible to trigger a retry against a
// later, different batch of retrieved chunks (see
// maybeRetryWithNextBand() in index.js for the full mechanism and why
// it exists -- in short: a genuinely relevant chunk can rank just
// outside the originally-retrieved top-K, and re-asking against the
// NEXT band of chunks, on its own rather than piled on top of the
// first band, can surface it without diluting the model's attention
// the way simply asking for more chunks at once would). Deliberately a
// short list here, not a hardcoded `category === 'Not addressed'`
// check at the call site, so adding 'Falls short' later -- discussed
// but not yet built, since a Falls-short result usually already
// contains real, correct partial material worth keeping regardless of
// what a retry finds, which is a different tradeoff than a
// Not-addressed result (which has nothing worth keeping on its own) --
// is a one-line change here rather than a new code path. "Unverified
// match" is deliberately NOT in this list either, for a different
// reason than "Falls short" above: a retry exists to go look for
// material that might not have been in the originally-retrieved
// chunks at all, but an "Unverified match" already found real,
// on-topic material and the model already judged it a genuine
// match -- the only thing missing is independent confirmation of a
// quote, which asking the SAME question against a different batch of
// chunks has no particular reason to supply. (Nothing stops a later
// change from adding it here too, the same one-line way, should that
// judgment change.)
const RETRY_TRIGGER_VERDICTS = ['Not addressed'];

/**
 * Combines one attribute's original result with a second attempt run
 * against a different, later batch of retrieved chunks -- see
 * maybeRetryWithNextBand() in index.js for when that second attempt
 * happens at all (only for a verdict in RETRY_TRIGGER_VERDICTS above,
 * and only when the original retrieval's own chunks all scored above
 * the run's relevance threshold, a proxy for "there's probably more
 * genuinely relevant material in this corpus worth checking the next
 * band of" rather than "this topic just isn't well covered here at
 * all").
 *
 * Compares `original.category` against `retry.category` using
 * VERDICT_ORDER above:
 *   - retry ranks WORSE than original: keeps `original` almost
 *     entirely as-is, only appending a short, generic note that a
 *     second batch was checked and didn't turn up anything more
 *     relevant -- never restating the retry's own (worse) verdict or
 *     text, which would just be noise under an already-superseded
 *     result.
 *   - retry ranks the SAME as original: keeps `original.category`,
 *     but appends the retry's own resultText after a short separator,
 *     so a reader sees the fuller picture of everywhere this
 *     attribute's material was actually checked.
 *   - retry ranks BETTER than original: same appending as the "same"
 *     case, but `category` becomes the retry's (better) one -- the
 *     retry found genuinely new, more complete evidence, so it's what
 *     gets credited, with the original attempt's own text kept too
 *     rather than discarded (nothing the original attempt said was
 *     WRONG, just incomplete).
 * Either way, `name`/`proposal` are untouched -- only `resultText` and
 * (sometimes) `category` change.
 *
 * @param {{name: string, proposal: string, resultText: string, category: string}} original
 * @param {{name: string, proposal: string, resultText: string, category: string}} retry
 * @returns {{name: string, proposal: string, resultText: string, category: string}}
 */
function mergeRetryRecord(original, retry) {
  const origRank = verdictRank(original.category);
  const retryRank = verdictRank(retry.category);

  if (retryRank < origRank) {
    return {
      ...original,
      resultText:
        `${original.resultText}\n\n(Also checked the next batch of retrieved chunks; ` +
        'found nothing more relevant there.)',
    };
  }

  const merged = {
    ...original,
    resultText:
      `${original.resultText}\n\n— Also checked the next batch of retrieved chunks —\n\n${retry.resultText}`,
  };
  if (retryRank > origRank) merged.category = retry.category;
  return merged;
}

module.exports = {
  parseComparisonAnswer,
  extractQuotesAndCitations,
  spliceVerifiedQuotes,
  verifyQuotesInPlace,
  resolveCitation,
  normalizeForQuoteMatch,
  hasVerifiedQuote,
  hasAnyVerbatimQuote,
  splitQuoteOnEllipsis,
  VERDICT_ORDER,
  verdictRank,
  RETRY_TRIGGER_VERDICTS,
  mergeRetryRecord,
};
