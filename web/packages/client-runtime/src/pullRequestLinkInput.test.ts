import { describe, expect, it } from "vite-plus/test";

import { parsePullRequestReference } from "./pullRequestLinkInput.ts";

describe("parsePullRequestReference", () => {
  it("accepts gh pr checkout commands with raw numbers", () => {
    expect(parsePullRequestReference("gh pr checkout 42")).toBe("42");
    expect(parsePullRequestReference("gh pr co 42")).toBe("42");
    expect(parsePullRequestReference("gh co 42")).toBe("42");
  });

  it("accepts cafe pr checkout commands with numbers and GitCafe URLs", () => {
    expect(parsePullRequestReference("cafe pr checkout #42")).toBe("42");
    expect(parsePullRequestReference("cafe pr checkout https://git.cafe/acme/api/pulls/7")).toBe(
      "https://git.cafe/acme/api/pulls/7",
    );
  });

  it("accepts fj pr checkout commands", () => {
    expect(parsePullRequestReference("fj pr checkout 42")).toBe("42");
  });

  it("accepts Azure DevOps Server pull request URLs on any host", () => {
    const url = "http://scm.example.test:8080/tfs/Collection/Project/_git/Repo/pullrequest/124";
    expect(parsePullRequestReference(url)).toBe(url);
    expect(
      parsePullRequestReference("https://dev.azure.com/acme/project/_git/repo/pullrequest/0"),
    ).toBeNull();
  });

  it("rejects non-pull-request input", () => {
    expect(parsePullRequestReference("feature/my-branch")).toBeNull();
  });

  it.each([
    "#0",
    "gh pr checkout 0",
    "9007199254740992",
    "https://github.com/acme/web/pull/0",
    "https://gitlab.com/acme/web/-/merge_requests/0",
  ])("rejects %s, which names no pull request", (input) => {
    expect(parsePullRequestReference(input)).toBeNull();
  });

  it("accepts the largest safe pull request number", () => {
    expect(parsePullRequestReference("9007199254740991")).toBe("9007199254740991");
  });
});
