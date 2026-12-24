import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPhotoPublisher } from "../../../src/engagement/browser-photo";
import {
  createFixture, NOW, startFixtureBrowser, stopFixtureBrowser,
} from "./photo-transport-fixture";

beforeAll(startFixtureBrowser, 30_000);
afterAll(stopFixtureBrowser, 30_000);

test("records selected-image dispatch when Threads uses the photo feed configure endpoint", async () => {
  // Given: the real SDK and an isolated browser, with the current one-photo API route.
  const fixture = await createFixture("/api/v1/media/configure_text_post_app_feed/");
  const publisher = await createPhotoPublisher(fixture.options, fixture.transport);
  try {
    await publisher.prepare();
    // When.
    const receipt = await publisher.submit(NOW);
    // Then: the image binding is retained and the canonical photo completes without another submit.
    expect({ postId: receipt?.id, dispatchId: fixture.state.dispatch?.postId,
      imageSha256: fixture.state.dispatch?.imageSha256, posts: fixture.state.posts })
      .toEqual({ postId: "8001", dispatchId: "8001", imageSha256: fixture.options.imageSha256, posts: 1 });
  } finally { await publisher.close(); }
}, 60_000);
