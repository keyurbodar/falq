import { describe, expect, it } from "@effect/vitest";

import {
  resolveChangeRequestMediaUrl,
  resolveRelativeArtifactLink,
} from "./pullRequestReferences.ts";

it("resolves relative links against the open report and leaves absolute links to the app", () => {
  const url = "https://github.com/acme/web/pull/7/artifacts/3";
  expect(resolveRelativeArtifactLink("#results", url)).toBe(`${url}#results`);
  expect(resolveRelativeArtifactLink("./4", url)).toBe(
    "https://github.com/acme/web/pull/7/artifacts/4",
  );
  expect(resolveRelativeArtifactLink("https://github.com/acme/web/pull/8", url)).toBeNull();
});

describe("change request media urls", () => {
  // regression: GitCafe's `/api/attachments/<id>` uploads rendered as missing local files
  it.each([
    ["/api/attachments/attach_1", "https://git.cafe/api/attachments/attach_1"],
    ["docs/a.png", "docs/a.png"],
  ])("resolves %s against the forge", (url, expected) => {
    const changeRequest = {
      provider: "gitcafe",
      url: "https://git.cafe/pingdotgg/t3code/pulls/31251",
    };
    expect(resolveChangeRequestMediaUrl(url, changeRequest)).toBe(expected);
  });

  // regression: images written relative to a GitHub pull request page rendered as missing local files
  it("resolves GitHub's page-relative links against the pull request", () => {
    const changeRequest = { provider: "github", url: "https://github.com/acme/web/pull/7" };
    expect(resolveChangeRequestMediaUrl("../blob/abc123/shot.png?raw=true", changeRequest)).toBe(
      "https://github.com/acme/web/blob/abc123/shot.png?raw=true",
    );
  });

  // regression: GitLab's project-relative `/uploads/<secret>/<name>` resolved against the origin
  it.each([
    [
      "merge_requests/7",
      `/uploads/${"0".repeat(32)}/shot.png`,
      `https://gitlab.example.com/group/Sub/app/uploads/${"0".repeat(32)}/shot.png`,
    ],
    [
      "merge_requests/7",
      "/-/project/42/uploads/x/a.png",
      "https://gitlab.example.com/-/project/42/uploads/x/a.png",
    ],
    [
      "issues/3",
      `/uploads/${"0".repeat(32)}/shot.png`,
      `https://gitlab.example.com/group/Sub/app/uploads/${"0".repeat(32)}/shot.png`,
    ],
  ])("resolves GitLab's %s page link %s against the project", (page, url, expected) => {
    const changeRequest = {
      provider: "gitlab",
      url: `https://gitlab.example.com/group/Sub/app/-/${page}`,
    };
    expect(resolveChangeRequestMediaUrl(url, changeRequest)).toBe(expected);
  });
});
