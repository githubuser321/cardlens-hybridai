export interface DemoEntryActions {
  termsAccepted(): boolean;
  startDemo(): void;
  /** Opens the terms dialog. True only after an explicit checked agreement. */
  askTerms(): Promise<boolean>;
  /** Records the same first-run acknowledgement as Continue. Does not grant cloud. */
  acceptTerms(): void;
}

export interface DemoEntry {
  request(): void;
}

/**
 * Shared path for Try demo statement.
 * Missing terms open a dialog. The demo starts only after that explicit
 * agreement, and this path never grants cloud consent.
 */
export function createDemoEntry(actions: DemoEntryActions): DemoEntry {
  let asking = false;
  return {
    request() {
      if (actions.termsAccepted()) {
        actions.startDemo();
        return;
      }
      if (asking) {
        return;
      }
      asking = true;
      void actions.askTerms().then((agreed) => {
        asking = false;
        if (!agreed) {
          return;
        }
        actions.acceptTerms();
        if (!actions.termsAccepted()) {
          return;
        }
        actions.startDemo();
      }, () => {
        asking = false;
      });
    },
  };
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
    root.querySelector(`#${id}`)?.addEventListener('click', () => {
      entry.request();
    });
  }
}
