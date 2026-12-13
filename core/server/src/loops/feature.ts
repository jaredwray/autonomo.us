import { ServiceError } from "../service-error.js";
import type { WorkspaceStore } from "../workspaces/store.js";
import type { LoopRepository } from "./repository.js";

export const LOOPS_OFF_MESSAGE =
	"Loops are off for this workspace. A workspace admin turns them on with PUT /v1/workspaces/<workspace id>/features.";

/**
 * Whether a workspace has loops on. A new workspace has them off. A
 * workspace from before the setting is decided the first time it is asked:
 * on when it already has loops, so nothing it had stops, and off otherwise.
 */
export class LoopsFeature {
	constructor(
		private readonly workspaces: Pick<
			WorkspaceStore,
			"features" | "setFeature"
		>,
		private readonly loops: Pick<LoopRepository, "list">,
	) {}

	async enabled(workspaceId: string): Promise<boolean> {
		const features = await this.workspaces.features(workspaceId);
		if (!features) return false;
		if (features.loops !== undefined) return features.loops;
		const had = (await this.loops.list(workspaceId)).length > 0;
		const decided = await this.workspaces.setFeature(
			workspaceId,
			"loops",
			had,
			"Gateway",
			// An admin who chose meanwhile keeps their choice.
			had
				? {
						detail: "Loops left on: this workspace already had loops.",
						undecided: true,
					}
				: { quiet: true, undecided: true },
		);
		return decided.features?.loops === true;
	}

	/** Refuses with 409 when the workspace has loops off. */
	async require(workspaceId: string): Promise<void> {
		if (!(await this.enabled(workspaceId)))
			throw new ServiceError(LOOPS_OFF_MESSAGE, 409);
	}
}
