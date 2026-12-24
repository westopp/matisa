// ────────────────────────────────────────────────────────────────────────────
// The update state machine, kept apart from electron-updater so it can be
// tested without Electron. main.ts feeds it the updater's events and hands it
// the updater's check; this decides what the window is told and when a check
// is allowed to run at all.
//
// Checks come from two places: the timer in main and the user pressing
// Refresh. Both go through `check`, and it refuses to start a second one while
// anything is in progress:
//
//   - a check already running is joined, not repeated;
//   - a download already running is reported, not restarted;
//   - a downloaded update is reported and left alone. Checking again would ask
//     electron-updater to fetch the same build a second time, and a failure on
//     that check would replace "ready" with "error" — the banner's Install
//     button would vanish over a download that is still sitting on disk.
// ────────────────────────────────────────────────────────────────────────────

export type UpdateState =
  | { readonly phase: "idle" }
  | { readonly phase: "downloading"; readonly version: string }
  | { readonly phase: "ready"; readonly version: string }
  | { readonly phase: "error"; readonly message: string }

/** What one check found, for the window to tell the user. */
export type UpdateCheckOutcome =
  /** This build has no feed — dev, or a local package. Nothing was asked. */
  | { readonly kind: "unsupported" }
  /** The feed's newest version is the one running. */
  | { readonly kind: "current"; readonly version: string }
  | { readonly kind: "downloading"; readonly version: string }
  | { readonly kind: "ready"; readonly version: string }
  | { readonly kind: "error"; readonly message: string }

/** The slice of electron-updater's check result this reads. */
export interface UpdaterCheckResult {
  readonly isUpdateAvailable: boolean
  readonly updateInfo: { readonly version: string }
}

export interface UpdatesDeps {
  /** false when the build has no feed; `check` then never calls the updater. */
  readonly enabled: boolean
  readonly currentVersion: string
  /** electron-updater's checkForUpdates. Resolves null when the updater is
   *  inactive (unpackaged), which is reported the same as no feed. */
  readonly checkForUpdates: () => Promise<UpdaterCheckResult | null>
  /** Called on every state change, to forward it to the window. */
  readonly publish: (state: UpdateState) => void
}

export interface Updates {
  readonly state: () => UpdateState
  readonly check: () => Promise<UpdateCheckOutcome>
  // electron-updater's events, forwarded by main.
  readonly onAvailable: (version: string) => void
  readonly onNotAvailable: () => void
  readonly onDownloaded: (version: string) => void
  readonly onError: (message: string) => void
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export const createUpdates = (deps: UpdatesDeps): Updates => {
  let state: UpdateState = { phase: "idle" }
  let inFlight: Promise<UpdateCheckOutcome> | null = null

  const set = (next: UpdateState): void => {
    state = next
    deps.publish(next)
  }

  const fromState = (): UpdateCheckOutcome | null =>
    state.phase === "ready" || state.phase === "downloading" ? { kind: state.phase, version: state.version } : null

  const run = async (): Promise<UpdateCheckOutcome> => {
    let result: UpdaterCheckResult | null
    try {
      result = await deps.checkForUpdates()
    } catch (err) {
      // electron-updater also emits "error" for this, which sets the state;
      // the outcome carries the same message so the caller need not wait for it.
      return { kind: "error", message: messageOf(err) }
    }
    if (result === null) return { kind: "unsupported" }
    if (!result.isUpdateAvailable) return { kind: "current", version: deps.currentVersion }
    // "update-available" fired before the check resolved, so the state already
    // says downloading — or ready, if the build was cached from an earlier run.
    return fromState() ?? { kind: "downloading", version: result.updateInfo.version }
  }

  return {
    state: () => state,
    check: () => {
      if (!deps.enabled) return Promise.resolve({ kind: "unsupported" })
      const busy = fromState()
      if (busy !== null) return Promise.resolve(busy)
      if (inFlight !== null) return inFlight
      inFlight = run().finally(() => {
        inFlight = null
      })
      return inFlight
    },
    onAvailable: (version) => set({ phase: "downloading", version }),
    // Clears an earlier error: the feed answered, so whatever failed has passed.
    onNotAvailable: () => {
      if (state.phase !== "ready") set({ phase: "idle" })
    },
    onDownloaded: (version) => set({ phase: "ready", version }),
    // A downloaded update outranks any later failure — it is still on disk and
    // still installable, and losing the banner over it would strand the user.
    onError: (message) => {
      if (state.phase !== "ready") set({ phase: "error", message })
    }
  }
}
