export interface DemoEntryActions {
  termsAccepted(): boolean;
  startDemo(trigger?: HTMLButtonElement): void | Promise<void>;
  available?(): boolean;
  onTermsWait?(trigger: HTMLButtonElement, waiting: boolean): void;
  /** Opens the terms dialog. True only after an explicit checked agreement. */
  askTerms(): Promise<boolean>;
  /** Records the same first-run acknowledgement as Continue. Does not grant cloud. */
  acceptTerms(): void;
}

export interface DemoEntry {
  request(trigger?: HTMLButtonElement): void;
}

/**
 * Shared path for Try demo statement.
 * Missing terms open a dialog. The demo starts only after that explicit
 * agreement, and this path never grants cloud consent.
 */
export function createDemoEntry(actions: DemoEntryActions): DemoEntry {
  let running = false;
  return {
    request(trigger) {
      if (running || actions.available?.() === false) return;
      running = true;
      void start(trigger).finally(() => { running = false; });
    },
  };

  async function start(trigger?: HTMLButtonElement): Promise<void> {
    if (!actions.termsAccepted()) {
      let agreed: boolean;
      if (trigger) actions.onTermsWait?.(trigger, true);
      try {
        agreed = await actions.askTerms();
      } catch {
        return;
      } finally {
        if (trigger) actions.onTermsWait?.(trigger, false);
      }
      if (!agreed) return;
      actions.acceptTerms();
      if (!actions.termsAccepted()) return;
    }
    await actions.startDemo(trigger);
  }
}

export function setDemoFeedback(trigger: HTMLButtonElement, label: string, stage: string, busy = true): void {
  const root = trigger.ownerDocument;
  for (const id of ['load-demo', 'empty-demo']) {
    const button = root.getElementById(id);
    if (!(button instanceof HTMLButtonElement)) continue;
    button.disabled = busy;
    button.setAttribute('aria-busy', String(busy && button === trigger));
    button.textContent = button === trigger && busy ? label : 'Try demo statement';
    const message = root.getElementById(`${id}-stage`);
    if (!message) continue;
    message.textContent = button === trigger ? stage : '';
    message.hidden = message.textContent.length === 0;
  }
}

/** Display every prepared prompt in the consent dialog. */
export async function openCloudImprovement(input: {
  prompts: readonly string[];
  ask: (preview: string) => Promise<boolean>;
}): Promise<boolean> {
  return input.prompts.length > 0 && input.ask(input.prompts.join('\n\n────────\n\n'));
}

export function wireDemoEntry(root: ParentNode, entry: DemoEntry): void {
  for (const id of ['load-demo', 'empty-demo']) {
    const button = root.querySelector(`#${id}`);
    if (button instanceof HTMLButtonElement) {
      button.addEventListener('click', () => entry.request(button));
    }
  }
}
