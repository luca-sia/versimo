/**
 * Automatic support for one project's own settings: what is wrong and what to do, in plain words.
 * It only reads what is stored, so a key revoked at the provider is not seen.
 */

export interface SetupState {
  /** The GitHub link, or null when there is none. `repo` is null until one is picked. */
  github: { repo: string | null } | null;
  /** The saved AI review choice. `own-key-unreadable` is a saved key that cannot be opened. */
  ai: 'off' | 'own-key' | 'own-key-unreadable' | 'credits';
  /** The owner's free credits this month, or undefined while free credits are not on. */
  credits: { left: number } | undefined;
  posthogUnreadable: boolean;
  slackUnreadable: boolean;
  modules: { module: string; healthy: boolean; last: string | null }[];
  readKey: boolean;
}

export type Place = 'github' | 'ai' | 'posthog' | 'slack' | 'keys' | 'modules';

export type Fix =
  | { action: 'open'; place: Place; label: string }
  | { action: 'use-credits'; label: string }
  | { action: 'rollback'; modules: string[]; label: string };

export interface Finding {
  id: string;
  level: 'problem' | 'setup';
  title: string;
  text: string;
  fix: Fix;
  modules?: string[];
}

const INTEGRATIONS = 'under Settings, Integrations';
const AGAIN = 'Try again in a few minutes. If it still cannot be read, add it again in the';

export function checkSetup(state: SetupState): Finding[] {
  const { github, ai, credits } = state;
  const onCredits = ai === 'credits' && credits !== undefined;
  const reviewsSetUp = ai === 'own-key' || ai === 'own-key-unreadable' || onCredits;
  // The card is named for what it offers, as in the app.
  const aiCard = `${credits ? 'Release checks' : 'AI on your own key'} card ${INTEGRATIONS}`;
  const found: Finding[] = [];
  const problem = (id: string, title: string, text: string, fix: Fix) => found.push({ id, level: 'problem', title, text, fix });
  const step = (id: string, title: string, text: string, fix: Fix) => found.push({ id, level: 'setup', title, text, fix });

  if (github && !github.repo) {
    problem(
      'repository-not-chosen',
      'No repository chosen',
      `GitHub is connected but no repository is picked. In the GitHub repository card ${INTEGRATIONS}, press Choose a repository. Then pick one and press Use this repository.`,
      { action: 'open', place: 'github', label: 'Choose a repository' },
    );
  }
  if (!github && reviewsSetUp) {
    problem(
      'reviews-without-repository',
      'Release check has no repository',
      `A release check is set up but no repository is linked, so no release check can run. In the GitHub repository card ${INTEGRATIONS}, press Connect GitHub and choose a repository.`,
      { action: 'open', place: 'github', label: 'Connect GitHub' },
    );
  }
  if (ai === 'own-key-unreadable') {
    problem('ai-key-unreadable', 'Anthropic key cannot be read', `Your saved Anthropic key cannot be opened just now. ${AGAIN} ${aiCard}.`, {
      action: 'open',
      place: 'ai',
      label: 'Check your Anthropic key',
    });
  }
  if (state.posthogUnreadable) {
    problem(
      'posthog-key-unreadable',
      'PostHog key cannot be read',
      `Your saved PostHog key cannot be opened just now, so flags are not updated. ${AGAIN} PostHog flags card ${INTEGRATIONS}.`,
      { action: 'open', place: 'posthog', label: 'Check your PostHog key' },
    );
  }
  if (state.slackUnreadable) {
    problem(
      'slack-webhook-unreadable',
      'Slack webhook cannot be read',
      `Your saved Slack webhook cannot be opened just now, so alerts are not sent. ${AGAIN} Slack alerts card ${INTEGRATIONS}.`,
      { action: 'open', place: 'slack', label: 'Check your Slack webhook' },
    );
  }
  if (onCredits && credits.left === 0) {
    problem(
      'credits-used-up',
      'Free AI credits used up',
      `You have no free AI credits left this month. They come back on the 1st (UTC). You can also add your own Anthropic key in the ${aiCard}.`,
      { action: 'open', place: 'ai', label: 'Add your own key' },
    );
  }
  const unhealthy = state.modules.filter((m) => !m.healthy).map((m) => m.module);
  if (unhealthy.length) {
    const rollback = state.modules.filter((m) => !m.healthy && m.last !== null).map((m) => m.module);
    const fix: Fix = rollback.length
      ? { action: 'rollback', modules: rollback, label: 'Roll back' }
      : { action: 'open', place: 'modules', label: 'Open Modules' };
    found.push({
      id: 'module-unhealthy',
      level: 'problem',
      title: 'Unhealthy modules',
      text: 'These modules are marked unhealthy. Users get the last version. A module with no last version stays on current. A mobile app that does not include that version may show nothing. To fix it, draft a new version on the Modules page and promote it. Where there is a last version, you can press Roll back instead.',
      fix,
      modules: unhealthy,
    });
  }

  if (!state.modules.length) {
    step('no-modules', 'No modules yet', 'Add your first module with Add module on the Modules page.', {
      action: 'open',
      place: 'modules',
      label: 'Add a module',
    });
  }
  // With AI review set up, the missing link is already reported as a problem.
  if (!github && !reviewsSetUp) {
    step(
      'github-not-connected',
      'GitHub not connected',
      `Release checks and patch drafts need a repository. In the GitHub repository card ${INTEGRATIONS}, press Connect GitHub.`,
      { action: 'open', place: 'github', label: 'Connect GitHub' },
    );
  }
  if (github?.repo && !reviewsSetUp) {
    step(
      'reviews-off',
      'Release check is off',
      credits
        ? `This project has no release check yet. In the ${aiCard}, press Use free credits, or add your Anthropic key and press Connect key.`
        : `This project has no release check yet. In the ${aiCard}, add your Anthropic key and press Connect key.`,
      credits && credits.left > 0
        ? { action: 'use-credits', label: 'Use free credits' }
        : { action: 'open', place: 'ai', label: 'Add your own key' },
    );
  }
  if (state.modules.length && !state.readKey) {
    step(
      'no-read-key',
      'No read key',
      'Apps cannot fetch module records from versimo.dev yet. If yours should, press Create read key under Settings, Keys. You only need a read key to read from versimo.dev.',
      { action: 'open', place: 'keys', label: 'Create a read key' },
    );
  }
  return found;
}
