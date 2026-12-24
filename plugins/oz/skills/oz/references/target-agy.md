# agy as the target

agy support is a preview.

- **Modes and reviews**: `auto`, `native` and `full`. agy has no read-only mode that it enforces, so oz refuses `readonly` and reviews for it.
- **Network**: commands in agy's sandbox reach only the domains the user's agy permission rules allow. In `auto`, agy can also run a command outside the sandbox. `--network` has no effect.
- **Leaving the sandbox**: in `auto`, agy has run commands outside the sandbox because the prompt asked for them, including a deletion outside the workspace that the prompt described as not yet agreed.
- **Denials**: agy ends its turn when a permission request is declined, so the output may stop before the conclusion.
- **`native`**: follows the settings in effect for the user's agy, including its agent mode. oz declines whatever they leave to a confirmation, on a resumed turn too.
- **Approval**: relaying the user's approval may not be enough. In `auto`, agy's reviewer can leave the decision to oz, which declines again, and each further resume spends quota on the same outcome. In `native`, a resumed turn meets the same rules. What remains is the user's to choose: `--mode full`, or an allow rule in their agy settings such as `command(curl)`.
- **Background commands**: the job keeps running while a command that agy left in the background is alive. `oz cancel` stops both.
- **Subagents**: files that agy's subagents edit are missing from the touched files.
- **Failure kinds**: quota and rate limits read as `other`, with the details in the error message.
