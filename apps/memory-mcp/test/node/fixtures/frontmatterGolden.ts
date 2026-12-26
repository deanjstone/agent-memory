// Mirror files paired with the ADR-006 hash their body had BEFORE argus#569
// replaced contentHash.ts's own frontmatter splitter with readFrontmatter.
// The hashes were produced by the old `bodyBelowFrontmatter` at 64a2705 and are
// pinned as literals on purpose: the reconciler compares a row's stored hash
// with the hash of its file on disk, so any LF file whose body splits
// differently would read as a hand edit and every deletion of it would be
// refused. Do not regenerate them from the current code — that would make the
// test agree with whatever the splitter does today.
export const GOLDEN_FIXTURES: Record<string, string> = {
  "mirror-written": "---\nname: pattern_x\ndescription: d\ntype: pattern\n---\n\nThe body the store holds.\n",
  "applies_to and carried keys": "---\nname: fact_disk\ndescription: \"quoted: value\"\ntype: fact\ntopic: homelab\napplies_to:\n  - homelab\n  - git\noriginSessionId: abc\ntags:\n  - one\n---\n\nFiled body.\n",
  "no frontmatter": "Just prose.\n",
  "unterminated frontmatter": "---\nname: pattern_x\nno closing fence\n",
  "empty frontmatter": "---\n---\nBody under an empty block.\n",
  "closing fence at EOF without newline": "---\nname: pattern_x\ntype: pattern\n---",
  "bare opening fence": "---\n",
  "two fences, no newline after the second": "---\n---",
  "horizontal rule in body": "---\nname: pattern_x\n---\n\nAbove.\n\n---\n\nBelow.\n",
  "four-dash and suffixed lines are not fences": "---\nname: pattern_x\n----\n---x\nmore: y\n---\n\nBody.\n",
  "leading blank line": "\n---\nname: pattern_x\n---\n\nBody.\n",
  "opening fence with trailing space": "--- \nname: pattern_x\n---\n\nBody.\n",
  "empty body": "---\nname: pattern_x\ntype: pattern\n---\n",
  "legacy nested metadata": "---\nname: pattern_x\ndescription: A thing\nmetadata:\n  type: pattern\n  node_type: memory\n---\n\nBody.\n",
  "surrounding whitespace in body": "---\nname: pattern_x\n---\n\n\n  Indented body.  \n\n\n",
  "unicode body": "---\nname: pattern_x\n---\n\nCafé — naïve 🚀 日本語\n",
  "no blank line after the fence": "---\nname: pattern_x\n---\nBody directly under.\n",
};

const digest = (...parts: string[]): string => parts.join("");

export const GOLDEN_HASHES: Record<string, string> = {
  "mirror-written": digest("9e69cda4cfe19b6d", "5696199afb61cc1d", "cedd2c217f038edc", "0a65779d600e2e80"),
  "applies_to and carried keys": digest("28b0060b125eb8b1", "5b54da6aaa07c6fa", "223b635aeba5c8da", "54e377503640a332"),
  "no frontmatter": digest("d0bf87d9c944f7ca", "8b313918304b98bf", "2828c38407356fcc", "371ca844821d284c"),
  "unterminated frontmatter": digest("959989445386df95", "efb2fbaeba8a57d5", "36efaf5393491357", "fa50011da3c1d076"),
  "empty frontmatter": digest("f55ea50d0a688b92", "baa539b11b74e741", "629e8e98bf1f76a9", "9f69fe9ca79a888c"),
  "closing fence at EOF without newline": digest("632f78630aac9ce7", "bfaabfa2f12271df", "816daaa13d7a61ec", "3a39206fe69d580d"),
  "bare opening fence": digest("cb3f91d54eee30e5", "3e35b2b99905f70f", "169ed549fd78909d", "3dac2defc9ed8d3b"),
  "two fences, no newline after the second": digest("fb21d87d9fd873b6", "726f71e741548e82", "bcc49d7d1278717d", "e0c9e4c97beebe44"),
  "horizontal rule in body": digest("01bb586bfdb9050a", "a85951fafc064b4b", "f3b3b4ca00c50148", "773a124bad1aa88c"),
  "four-dash and suffixed lines are not fences": digest("521b25cc458684eb", "504a7c885adccd74", "8cf2f97429ff80a1", "4886d0804d62c862"),
  "leading blank line": digest("f980e1c5dba3dc2c", "b74316ba2b02a7be", "667fa90bbd5f69c4", "e7602855d79f07dc"),
  "opening fence with trailing space": digest("80e729475e8eea6d", "19863e640cfab96d", "818743cc4cf6c5ad", "a90a71da7d695733"),
  "empty body": digest("e3b0c44298fc1c14", "9afbf4c8996fb924", "27ae41e4649b934c", "a495991b7852b855"),
  "legacy nested metadata": digest("521b25cc458684eb", "504a7c885adccd74", "8cf2f97429ff80a1", "4886d0804d62c862"),
  "surrounding whitespace in body": digest("4ce04e7ba541babe", "810003682c8edbac", "7f11e939b8606068", "37274f9ba0395fff"),
  "unicode body": digest("16a3cfa67a81af09", "ae1354a714e9da05", "83b82a312f335eb3", "370ce34fed6d0118"),
  "no blank line after the fence": digest("e1142bf194ffa2e4", "ca1f0fa74383fef4", "b3741914d7feade4", "9612f30b092ab605"),
};
