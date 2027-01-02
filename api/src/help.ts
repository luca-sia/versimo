import { HELP_ARTICLES, type HelpArticle } from './help-articles.js';
import { HttpError } from './http.js';

export const HELP_BODY_MAX = 4 * 1024;

const QUESTION_MIN = 2;
const QUESTION_MAX = 500;

/** A word in the title or the matching words counts this much. One only in the text counts 1. */
const STRONG = 3;
/** The share of the question, weighed by rarity, that an article must cover to be the answer. */
const ANSWER_MIN = 0.5;
const RELATED_MAX = 3;

const STOP = new Set(
  `a about after all am an and any are as at be been before but by can cannot could did do does doing don for from get
  gets got had has have having how i if in into is isn it its just like make me mine more my need no not of off
  on one only or our please put s set should so some t than that the their them then there these they thing things
  this those to too up us use used using versimo want was way we were what when where which who why will with
  would you your between difference tell many much each
  go if from happen something anything see work better`.split(/\s+/),
);

/** Words customers use for one of ours. */
const SAME: Partial<Record<string, string>> = {
  people: 'user',
  person: 'user',
  customers: 'user',
  repo: 'repository',
  pick: 'choose',
  show: 'list',
  shown: 'list',
  showing: 'list',
};

/**
 * Phrases read as one thing before the text is split into words. Each is narrow on purpose: a single word such as
 * "now", "left" or "safe" would pull other questions to the wrong article.
 */
const PHRASES: readonly (readonly [RegExp, string])[] = [
  // Signing in and out is about the account, not the change log.
  [/(?<!\bthe )(?<!\ba )(?<!\ban )(?<!\bmy )(?<!\bour )(?<!\byour )(?<!\bthis )(?<!\bthat )(?<!\bits )(?<!\btheir )(?<!\bhis )(?<!\bher )\b(?:log|sign)(?:s|ed|ged|ned|ing|ging|ning)?(?:[ -]?(?:in|out)| into)\b/g, 'login'],
  // Versimo's review of a pull request has two names.
  [/\brelease[ -]checks?\b/g, 'ai review'],
  [/\b(ai review) (?:(?:did|does|has)n['’]?t |(?:did |does |has )?not |never )run\b/g, '$1 skipped'],
  // A review that stopped is the skipped review article.
  [/\bai reviews? (?:(?:have|has|had|did|does|do|is|are|was|were) )?(?:not )?stop(?:ped|s|ping)?\b/g, 'ai review skipped'],
  // Both ways of paying stop by removing the key.
  [/\bstop (?:(?:the|all) )?ai review(?:s|ing)?\b/g, 'stop anthropic key'],
  // No article covers these, so they must not reach the account or the rollout article.
  [/\b(?:project|module) name\b|\bname of (?:the|my|a|our) (?:project|module)\b/g, 'projectname'],
  [/\b(?:add|invite|remove) (?:(?:a|an|another|new|more) )*(?:user|member|colleague|teammate|person)s?\b(?! (?:to|on) next)/g, 'teammember'],
  [/\b(?:email|text)(?:ed)? (?:(?:me|us) )?(?:when|if)\b/g, 'alert notification when'],
  [/\bgo(?:ing)? back to (?:\S+ ){0,2}?(?:version|release)\b/g, 'roll back version'],
  [/\bcredits? (?:do (?:i|we) have )?(?:left|remaining)\b/g, 'credits'],
  [/\b(?:(?:ran|run|runs|running) )?out of (?:free )?credits?\b/g, 'credits limit'],
  [/\b((?:everyone|everybody)\b.*?\b(?:get|gets|getting|receive|receives)\b.*?\b(?:new )?(?:version|release|build)\b)(?:\s+now\b)?/g, '$1 promote'],
  // Only the customer's own code, and not when a key is named.
  [/^(?!.*\bkeys?\b)(.*?\b(?:my|our)\s+code\b.*?)\b(?:safe|secure)\b/g, '$1privacy'],
];

/** Light stemming, only so that word forms meet: plural, ing and ed. */
function stem(word: string): string {
  let out = word;
  if (out.length > 4 && out.endsWith('ies')) out = `${out.slice(0, -3)}y`;
  else if (out.length > 3 && out.endsWith('s') && !out.endsWith('ss')) out = out.slice(0, -1);
  const ending = /^(.{3,}?)(?:ing|ed)$/.exec(out)?.[1];
  // "dropped" and "drop" meet, "rolled" and "roll" stay as they are.
  if (ending) out = ending.length > 3 ? ending.replace(/([^aeiouls])\1$/, '$1') : ending;
  // "release", "released" and "releasing" all end up as "releas".
  return out.length > 3 ? out.replace(/e$/, '') : out;
}

function terms(text: string): string[] {
  const lower = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  const plain = PHRASES.reduce((out, [phrase, as]) => out.replace(phrase, as), lower);
  // "10%" reads as "10 percent", and people are users.
  const words = plain.replace(/%/g, ' percent ').split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w));
  const stems = words.map((w) => stem(Object.hasOwn(SAME, w) ? SAME[w]! : w));
  return [...new Set(stems.filter((w) => !STOP.has(w)))];
}

export interface Help {
  answer: HelpArticle | null;
  related: HelpArticle[];
}

/**
 * Scores each article by the words it shares with the question. Rare words count more, and so do words in
 * the title or the matching words. The answer must also cover enough of the question, so a question that is
 * mostly about something else gets none.
 */
export function findHelp(question: string, articles: readonly HelpArticle[] = HELP_ARTICLES): Help {
  const indexed = articles.map((article) => ({
    article,
    title: new Set(terms(article.title)),
    strong: new Set(terms(`${article.title} ${article.words.join(' ')}`)),
    text: new Set(terms(article.text)),
  }));
  const asked = terms(question).map((term) => {
    const found = indexed.filter((a) => a.strong.has(term) || a.text.has(term)).length;
    // A word no article has weighs the most, against every article alike.
    return { term, rarity: Math.log(1 + articles.length / Math.max(found, 1)) };
  });
  const most = STRONG * asked.reduce((sum, a) => sum + a.rarity, 0);
  const ranked = indexed
    .map(({ article, title, strong, text }) => {
      let score = 0;
      let inTitle = 0;
      let matched = false;
      for (const { term, rarity } of asked) {
        if (strong.has(term)) {
          matched = true;
          score += STRONG * rarity;
          if (title.has(term)) inTitle += rarity;
        } else if (text.has(term)) score += rarity;
      }
      return { article, score, inTitle: inTitle / Math.max(title.size, 1), matched };
    })
    // Only a match in a title or the matching words is worth showing. A tie goes to the closer title.
    .filter((r) => r.matched)
    .sort((a, b) => b.score - a.score || b.inTitle - a.inTitle);
  const answer = ranked[0] && ranked[0].score / most >= ANSWER_MIN ? ranked[0].article : null;
  const related = ranked
    .map((r) => r.article)
    .filter((a) => a !== answer)
    .slice(0, RELATED_MAX);
  return { answer, related };
}

/** The question in a request body, or a 400 that never repeats what was sent. */
export function parseQuestion(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'Send a JSON object');
  const { question } = value as Record<string, unknown>;
  const words = typeof question === 'string' ? question.trim() : '';
  if (words.length < QUESTION_MIN || words.length > QUESTION_MAX) {
    throw new HttpError(400, `Send a question of ${QUESTION_MIN} to ${QUESTION_MAX} characters`);
  }
  return words;
}
