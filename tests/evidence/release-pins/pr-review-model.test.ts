import { expect, test } from "bun:test";
import { DEFAULT_PR_REVIEW_MODEL } from "../../../src/config/models";
import { reviewModel } from "../../../scripts/ci/pr-review.mjs";

test("pr-review resolves DEFAULT_PR_REVIEW_MODEL from the registry and honors REVIEW_MODEL override", async () => {
  expect(await reviewModel({})).toBe(DEFAULT_PR_REVIEW_MODEL);
  expect(await reviewModel({ REVIEW_MODEL: "" })).toBe(DEFAULT_PR_REVIEW_MODEL);
  expect(await reviewModel({ REVIEW_MODEL: "custom-review-model" })).toBe("custom-review-model");
});
