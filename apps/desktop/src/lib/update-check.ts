import type { UpdateCheckOutcome } from "./native"

/** The toast a manual update check ends in. `null` for a build with no feed:
 *  Refresh still refreshes there, and saying "updates are unavailable" on every
 *  press of it would be noise about something the user cannot change. */
export interface UpdateCheckNotice {
  readonly tone: "success" | "info" | "error"
  readonly title: string
  readonly description: string
}

export const describeUpdateCheck = (outcome: UpdateCheckOutcome): UpdateCheckNotice | null => {
  switch (outcome.kind) {
    case "unsupported":
      return null
    case "current":
      return {
        tone: "success",
        title: "Matisa is up to date",
        description: `${outcome.version} is the newest version.`
      }
    case "downloading":
      return {
        tone: "info",
        title: `Downloading Matisa ${outcome.version}`,
        description: "It will show at the top of the window when it is ready to install."
      }
    case "ready":
      return {
        tone: "info",
        title: `Matisa ${outcome.version} is ready to install`,
        description: "Install it from the notice at the top of the window."
      }
    case "error":
      // electron-updater's messages can carry a whole HTTP response after the
      // first line. The first line is the part a person can act on.
      return {
        tone: "error",
        title: "Could not check for updates",
        description: outcome.message.split("\n")[0]?.trim() || "The update feed did not answer."
      }
  }
}
