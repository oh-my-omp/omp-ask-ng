import { describe, expect, it } from "bun:test";
import { TERN_RUNTIME } from "./substitutions.ts";
import { loadTernFake } from "./tern-fake.ts";

describe("the substitutions registered with their blind spots", () => {
	it("cover every Tern API the runtime double stands in for", async () => {
		const fake = await loadTernFake([]);
		try {
			const registered = TERN_RUNTIME.flatMap((standIn) => standIn.members).sort();
			expect(await fake.json("fake.api()")).toEqual(registered);
		} finally {
			fake.destroy();
		}
	});
});
