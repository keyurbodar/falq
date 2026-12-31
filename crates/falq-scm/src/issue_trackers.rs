//! Live HTTP clients for Linear (GraphQL), Jira (REST v3), and GitHub Issues.
//!
//! - [`LinearClient`]: GraphQL queries & mutations against `https://api.linear.app/graphql`.
//! - [`JiraClient`]: REST v3 against `https://<site>.atlassian.net` with Bearer or Basic auth.
//! - [`GitHubIssuesClient`]: ETag-cached reads via [`ForgeClient::get_json_etag_cached`] plus
//!   `POST`/`PATCH` mutations via `reqwest`.

use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::ScmError;
use crate::forge::ForgeClient;
use crate::types::{IssueSummary, now_ms};

const DEFAULT_USER_AGENT: &str = "falq-scm/0.1";

/// Workflow state returned by Linear's `workflowStates` GraphQL query.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
pub struct LinearWorkflowState {
    pub id: String,
    pub name: String,
    pub state_type: String,
    pub color: Option<String>,
    pub position: Option<i64>,
}

/// Authentication mode for [`JiraClient`].
#[derive(Clone, Debug)]
pub enum JiraAuth {
    /// OAuth / personal access Bearer token.
    Bearer(String),
    /// Atlassian Cloud Basic auth (`email:api_token`).
    Basic { email: String, api_token: String },
}

impl JiraAuth {
    fn authorization_header(&self) -> String {
        match self {
            Self::Bearer(token) => format!("Bearer {token}"),
            Self::Basic { email, api_token } => {
                let raw = format!("{email}:{api_token}");
                format!("Basic {}", base64_encode(raw.as_bytes()))
            }
        }
    }
}

/// Live Linear GraphQL API client.
#[derive(Clone)]
pub struct LinearClient {
    http: reqwest::Client,
    endpoint: String,
    api_key: String,
}

impl std::fmt::Debug for LinearClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LinearClient")
            .field("endpoint", &self.endpoint)
            .finish_non_exhaustive()
    }
}

impl LinearClient {
    /// Default Linear GraphQL endpoint.
    pub const DEFAULT_ENDPOINT: &'static str = "https://api.linear.app/graphql";

    /// Constructs a [`LinearClient`] targeting [`Self::DEFAULT_ENDPOINT`].
    pub fn new(api_key: impl Into<String>) -> Result<Self, ScmError> {
        Self::with_endpoint(api_key, Self::DEFAULT_ENDPOINT)
    }

    /// Constructs a [`LinearClient`] targeting a custom endpoint (e.g., loopback test server).
    pub fn with_endpoint(
        api_key: impl Into<String>,
        endpoint: impl Into<String>,
    ) -> Result<Self, ScmError> {
        let http = build_http_client()?;
        Ok(Self {
            http,
            endpoint: endpoint.into(),
            api_key: api_key.into(),
        })
    }

    /// Executes a GraphQL query/mutation and returns the decoded `data` object.
    async fn graphql(&self, query: &str, variables: Value) -> Result<Value, ScmError> {
        let payload = json!({
            "query": query,
            "variables": variables,
        });
        let resp = self
            .http
            .post(&self.endpoint)
            .header(AUTHORIZATION, self.api_key.as_str())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json")
            .header(USER_AGENT, DEFAULT_USER_AGENT)
            .json(&payload)
            .send()
            .await
            .map_err(|e| ScmError::Forge(format!("linear graphql request failed: {e}")))?;

        let status = resp.status();
        let body: Value = resp
            .json()
            .await
            .map_err(|e| ScmError::Forge(format!("linear graphql json decode failed: {e}")))?;

        if !status.is_success() {
            return Err(ScmError::Forge(format!(
                "linear graphql returned HTTP {status}: {body}"
            )));
        }

        if let Some(errors) = body.get("errors").and_then(Value::as_array)
            && !errors.is_empty()
        {
            let msg = errors
                .iter()
                .filter_map(|e| e.get("message").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("; ");
            return Err(ScmError::Forge(format!("linear graphql error: {msg}")));
        }

        body.get("data")
            .cloned()
            .ok_or_else(|| ScmError::Forge("linear graphql response missing 'data'".to_owned()))
    }

    /// Lists issues, optionally filtered by team key.
    pub async fn list_issues(
        &self,
        team_key: Option<&str>,
        limit: usize,
    ) -> Result<Vec<IssueSummary>, ScmError> {
        let query = r#"
            query ListIssues($first: Int!, $filter: IssueFilter) {
              issues(first: $first, filter: $filter) {
                nodes {
                  id
                  identifier
                  number
                  title
                  description
                  url
                  state { name }
                  creator { name email }
                  team { key }
                  labels { nodes { name } }
                }
              }
            }
        "#;
        let filter = match team_key {
            Some(key) => json!({ "team": { "key": { "eq": key } } }),
            None => Value::Null,
        };
        let data = self
            .graphql(
                query,
                json!({ "first": limit.clamp(1, 250), "filter": filter }),
            )
            .await?;

        let nodes = data
            .pointer("/issues/nodes")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                ScmError::Forge("linear list_issues response missing issues.nodes".to_owned())
            })?;

        Ok(nodes.iter().map(parse_linear_issue).collect())
    }

    /// Fetches a single Linear issue by ID or identifier.
    pub async fn get_issue(&self, id: &str) -> Result<IssueSummary, ScmError> {
        let query = r#"
            query GetIssue($id: String!) {
              issue(id: $id) {
                id
                identifier
                number
                title
                description
                url
                state { name }
                creator { name email }
                team { key }
                labels { nodes { name } }
              }
            }
        "#;
        let data = self.graphql(query, json!({ "id": id })).await?;
        let issue = data
            .get("issue")
            .filter(|v| !v.is_null())
            .ok_or_else(|| ScmError::NotFound(format!("linear issue '{id}' not found")))?;
        Ok(parse_linear_issue(issue))
    }

    /// Creates a new Linear issue.
    pub async fn create_issue(
        &self,
        team_id: &str,
        title: &str,
        description: Option<&str>,
        state_id: Option<&str>,
    ) -> Result<IssueSummary, ScmError> {
        let query = r#"
            mutation CreateIssue($input: IssueCreateInput!) {
              issueCreate(input: $input) {
                success
                issue {
                  id
                  identifier
                  number
                  title
                  description
                  url
                  state { name }
                  creator { name email }
                  team { key }
                  labels { nodes { name } }
                }
              }
            }
        "#;
        let mut input = json!({
            "teamId": team_id,
            "title": title,
        });
        if let Some(obj) = input.as_object_mut() {
            if let Some(desc) = description {
                obj.insert("description".to_owned(), Value::String(desc.to_owned()));
            }
            if let Some(sid) = state_id {
                obj.insert("stateId".to_owned(), Value::String(sid.to_owned()));
            }
        }
        let data = self.graphql(query, json!({ "input": input })).await?;
        let issue = data
            .pointer("/issueCreate/issue")
            .filter(|v| !v.is_null())
            .ok_or_else(|| {
                ScmError::Forge("linear create_issue response missing issueCreate.issue".to_owned())
            })?;
        Ok(parse_linear_issue(issue))
    }

    /// Updates an existing Linear issue.
    pub async fn update_issue(
        &self,
        id: &str,
        title: Option<&str>,
        description: Option<&str>,
        state_id: Option<&str>,
    ) -> Result<IssueSummary, ScmError> {
        let query = r#"
            mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
              issueUpdate(id: $id, input: $input) {
                success
                issue {
                  id
                  identifier
                  number
                  title
                  description
                  url
                  state { name }
                  creator { name email }
                  team { key }
                  labels { nodes { name } }
                }
              }
            }
        "#;
        let mut input = serde_json::Map::new();
        if let Some(t) = title {
            input.insert("title".to_owned(), Value::String(t.to_owned()));
        }
        if let Some(d) = description {
            input.insert("description".to_owned(), Value::String(d.to_owned()));
        }
        if let Some(s) = state_id {
            input.insert("stateId".to_owned(), Value::String(s.to_owned()));
        }
        let data = self
            .graphql(query, json!({ "id": id, "input": Value::Object(input) }))
            .await?;
        let issue = data
            .pointer("/issueUpdate/issue")
            .filter(|v| !v.is_null())
            .ok_or_else(|| {
                ScmError::Forge("linear update_issue response missing issueUpdate.issue".to_owned())
            })?;
        Ok(parse_linear_issue(issue))
    }

    /// Adds a comment to a Linear issue, returning the created comment ID.
    pub async fn add_comment(&self, issue_id: &str, body: &str) -> Result<String, ScmError> {
        let query = r#"
            mutation AddComment($input: CommentCreateInput!) {
              commentCreate(input: $input) {
                success
                comment { id }
              }
            }
        "#;
        let data = self
            .graphql(
                query,
                json!({ "input": { "issueId": issue_id, "body": body } }),
            )
            .await?;
        data.pointer("/commentCreate/comment/id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| {
                ScmError::Forge(
                    "linear add_comment response missing commentCreate.comment.id".to_owned(),
                )
            })
    }

    /// Lists Linear workflow states, optionally filtered by team ID.
    pub async fn list_workflow_states(
        &self,
        team_id: Option<&str>,
    ) -> Result<Vec<LinearWorkflowState>, ScmError> {
        let query = r#"
            query ListWorkflowStates($filter: WorkflowStateFilter) {
              workflowStates(filter: $filter) {
                nodes {
                  id
                  name
                  type
                  color
                  position
                }
              }
            }
        "#;
        let filter = match team_id {
            Some(id) => json!({ "team": { "id": { "eq": id } } }),
            None => Value::Null,
        };
        let data = self.graphql(query, json!({ "filter": filter })).await?;
        let nodes = data
            .pointer("/workflowStates/nodes")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                ScmError::Forge(
                    "linear list_workflow_states response missing workflowStates.nodes".to_owned(),
                )
            })?;

        Ok(nodes
            .iter()
            .map(|n| LinearWorkflowState {
                id: str_field(n, "id"),
                name: str_field(n, "name"),
                state_type: str_field(n, "type"),
                color: n.get("color").and_then(Value::as_str).map(ToOwned::to_owned),
                position: n.get("position").and_then(|v| {
                    v.as_i64()
                        .or_else(|| v.as_f64().map(|f| f.round() as i64))
                }),
            })
            .collect())
    }
}

/// Live Jira REST API v3 client (`https://<site>.atlassian.net`).
#[derive(Clone)]
pub struct JiraClient {
    http: reqwest::Client,
    base_url: String,
    auth: JiraAuth,
}

impl std::fmt::Debug for JiraClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JiraClient")
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

impl JiraClient {
    /// Constructs a [`JiraClient`] targeting `base_url` (trailing slash stripped).
    pub fn new(base_url: impl Into<String>, auth: JiraAuth) -> Result<Self, ScmError> {
        let http = build_http_client()?;
        let base = base_url.into().trim_end_matches('/').to_owned();
        Ok(Self {
            http,
            base_url: base,
            auth,
        })
    }

    /// Searches issues using `POST /rest/api/3/search/jql`.
    pub async fn search_issues(
        &self,
        jql: &str,
        max_results: usize,
    ) -> Result<Vec<IssueSummary>, ScmError> {
        let url = format!("{}/rest/api/3/search/jql", self.base_url);
        let body = json!({
            "jql": jql,
            "maxResults": max_results.clamp(1, 100),
            "fields": ["summary", "description", "status", "creator", "labels", "project"],
        });
        let val = self.send_json(reqwest::Method::POST, &url, Some(&body)).await?;
        let issues = val
            .get("issues")
            .and_then(Value::as_array)
            .ok_or_else(|| ScmError::Forge("jira search_issues response missing 'issues'".to_owned()))?;
        Ok(issues
            .iter()
            .map(|item| parse_jira_issue(item, &self.base_url))
            .collect())
    }

    /// Fetches a single issue via `GET /rest/api/3/issue/{key}`.
    pub async fn get_issue(&self, key: &str) -> Result<IssueSummary, ScmError> {
        let url = format!("{}/rest/api/3/issue/{key}", self.base_url);
        let val = self.send_json(reqwest::Method::GET, &url, None).await?;
        Ok(parse_jira_issue(&val, &self.base_url))
    }

    /// Creates a Jira issue via `POST /rest/api/3/issue`.
    pub async fn create_issue(
        &self,
        project_key: &str,
        issue_type: &str,
        summary: &str,
        description: Option<&str>,
    ) -> Result<IssueSummary, ScmError> {
        let url = format!("{}/rest/api/3/issue", self.base_url);
        let mut fields = json!({
            "project": { "key": project_key },
            "issuetype": { "name": issue_type },
            "summary": summary,
        });
        if let Some(desc) = description
            && let Some(obj) = fields.as_object_mut()
        {
            obj.insert("description".to_owned(), adf_document(desc));
        }
        let body = json!({ "fields": fields });
        let created = self.send_json(reqwest::Method::POST, &url, Some(&body)).await?;
        let key = created
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let id = created
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(key);
        Ok(IssueSummary {
            id: id.to_owned(),
            tracker_id: "jira".to_owned(),
            repo_key: project_key.to_owned(),
            number: parse_trailing_number(key),
            title: summary.to_owned(),
            body: description.map(ToOwned::to_owned),
            state: "open".to_owned(),
            author: String::new(),
            labels: Vec::new(),
            html_url: (!key.is_empty()).then(|| format!("{}/browse/{key}", self.base_url)),
            updated_at_ms: now_ms(),
        })
    }

    /// Transitions a Jira issue via `POST /rest/api/3/issue/{key}/transitions`.
    pub async fn transition_issue(&self, key: &str, transition_id: &str) -> Result<(), ScmError> {
        let url = format!("{}/rest/api/3/issue/{key}/transitions", self.base_url);
        let body = json!({ "transition": { "id": transition_id } });
        let _ = self.send_json_allow_empty(reqwest::Method::POST, &url, Some(&body)).await?;
        Ok(())
    }

    /// Adds a comment via `POST /rest/api/3/issue/{key}/comment`, returning the comment ID.
    pub async fn add_comment(&self, key: &str, body: &str) -> Result<String, ScmError> {
        let url = format!("{}/rest/api/3/issue/{key}/comment", self.base_url);
        let payload = json!({ "body": adf_document(body) });
        let val = self.send_json(reqwest::Method::POST, &url, Some(&payload)).await?;
        val.get("id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| ScmError::Forge("jira add_comment response missing 'id'".to_owned()))
    }

    async fn send_json(
        &self,
        method: reqwest::Method,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Value, ScmError> {
        let raw = self.send_json_allow_empty(method, url, body).await?;
        serde_json::from_slice(&raw)
            .map_err(|e| ScmError::Forge(format!("jira json decode {url} failed: {e}")))
    }

    async fn send_json_allow_empty(
        &self,
        method: reqwest::Method,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Vec<u8>, ScmError> {
        let mut req = self
            .http
            .request(method, url)
            .header(AUTHORIZATION, self.auth.authorization_header())
            .header(ACCEPT, "application/json")
            .header(USER_AGENT, DEFAULT_USER_AGENT);
        if let Some(payload) = body {
            req = req.header(CONTENT_TYPE, "application/json").json(payload);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| ScmError::Forge(format!("jira request {url} failed: {e}")))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| ScmError::Forge(format!("jira body read {url} failed: {e}")))?;
        if !status.is_success() {
            let text = String::from_utf8_lossy(&bytes);
            return Err(ScmError::Forge(format!(
                "jira request {url} returned HTTP {status}: {text}"
            )));
        }
        Ok(bytes.to_vec())
    }
}

/// Live GitHub Issues client using [`ForgeClient::get_json_etag_cached`] for conditional reads
/// and `reqwest` `POST`/`PATCH` for mutations.
#[derive(Clone)]
pub struct GitHubIssuesClient {
    forge: ForgeClient,
    http: reqwest::Client,
    api_base: String,
    bearer_token: Option<String>,
}

impl std::fmt::Debug for GitHubIssuesClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GitHubIssuesClient")
            .field("api_base", &self.api_base)
            .finish_non_exhaustive()
    }
}

impl GitHubIssuesClient {
    /// Default GitHub REST API base URL.
    pub const DEFAULT_API_BASE: &'static str = "https://api.github.com";

    /// Constructs a [`GitHubIssuesClient`] targeting [`Self::DEFAULT_API_BASE`].
    pub fn new(forge: ForgeClient, bearer_token: Option<String>) -> Result<Self, ScmError> {
        Self::with_api_base(forge, Self::DEFAULT_API_BASE, bearer_token)
    }

    /// Constructs a [`GitHubIssuesClient`] with a custom API base URL.
    pub fn with_api_base(
        forge: ForgeClient,
        api_base: impl Into<String>,
        bearer_token: Option<String>,
    ) -> Result<Self, ScmError> {
        let http = build_http_client()?;
        Ok(Self {
            forge,
            http,
            api_base: api_base.into().trim_end_matches('/').to_owned(),
            bearer_token,
        })
    }

    /// Lists issues via conditional ETag GET. Returns `(issues, cache_hit)`.
    pub async fn list_issues(
        &self,
        owner: &str,
        repo: &str,
        state: &str,
    ) -> Result<(Vec<IssueSummary>, bool), ScmError> {
        let url = format!("{}/repos/{owner}/{repo}/issues?state={state}", self.api_base);
        let cache_key = format!("gh:issues:{owner}/{repo}:{state}");
        let (val, hit) = self
            .forge
            .get_json_etag_cached(&cache_key, &url, self.bearer_token.as_deref())
            .await?;
        let arr = val
            .as_array()
            .ok_or_else(|| ScmError::Forge("github list_issues response is not an array".to_owned()))?;
        let repo_key = format!("{owner}/{repo}");
        let issues = arr
            .iter()
            .filter(|v| v.get("pull_request").is_none())
            .map(|v| parse_github_issue(v, &repo_key))
            .collect();
        Ok((issues, hit))
    }

    /// Fetches a single issue via conditional ETag GET. Returns `(issue, cache_hit)`.
    pub async fn get_issue(
        &self,
        owner: &str,
        repo: &str,
        number: u64,
    ) -> Result<(IssueSummary, bool), ScmError> {
        let url = format!("{}/repos/{owner}/{repo}/issues/{number}", self.api_base);
        let cache_key = format!("gh:issue:{owner}/{repo}:{number}");
        let (val, hit) = self
            .forge
            .get_json_etag_cached(&cache_key, &url, self.bearer_token.as_deref())
            .await?;
        Ok((parse_github_issue(&val, &format!("{owner}/{repo}")), hit))
    }

    /// Lists issue comments via conditional ETag GET. Returns `(comments, cache_hit)`.
    pub async fn list_comments(
        &self,
        owner: &str,
        repo: &str,
        number: u64,
    ) -> Result<(Vec<Value>, bool), ScmError> {
        let url = format!(
            "{}/repos/{owner}/{repo}/issues/{number}/comments",
            self.api_base
        );
        let cache_key = format!("gh:issue-comments:{owner}/{repo}:{number}");
        let (val, hit) = self
            .forge
            .get_json_etag_cached(&cache_key, &url, self.bearer_token.as_deref())
            .await?;
        let arr = val
            .as_array()
            .cloned()
            .ok_or_else(|| ScmError::Forge("github list_comments response is not an array".to_owned()))?;
        Ok((arr, hit))
    }

    /// Creates a new GitHub issue (`POST /repos/{owner}/{repo}/issues`).
    pub async fn create_issue(
        &self,
        owner: &str,
        repo: &str,
        title: &str,
        body: Option<&str>,
        labels: &[String],
    ) -> Result<IssueSummary, ScmError> {
        let url = format!("{}/repos/{owner}/{repo}/issues", self.api_base);
        let mut payload = json!({
            "title": title,
            "labels": labels,
        });
        if let Some(b) = body
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert("body".to_owned(), Value::String(b.to_owned()));
        }
        let val = self.mutate(reqwest::Method::POST, &url, &payload).await?;
        Ok(parse_github_issue(&val, &format!("{owner}/{repo}")))
    }

    /// Posts a comment on a GitHub issue (`POST /repos/{owner}/{repo}/issues/{number}/comments`).
    pub async fn add_comment(
        &self,
        owner: &str,
        repo: &str,
        number: u64,
        body: &str,
    ) -> Result<String, ScmError> {
        let url = format!(
            "{}/repos/{owner}/{repo}/issues/{number}/comments",
            self.api_base
        );
        let val = self
            .mutate(reqwest::Method::POST, &url, &json!({ "body": body }))
            .await?;
        val.get("id")
            .map(value_to_id_string)
            .ok_or_else(|| ScmError::Forge("github add_comment response missing 'id'".to_owned()))
    }

    /// Updates a GitHub issue's state (`PATCH /repos/{owner}/{repo}/issues/{number}`).
    pub async fn set_state(
        &self,
        owner: &str,
        repo: &str,
        number: u64,
        state: &str,
    ) -> Result<IssueSummary, ScmError> {
        let url = format!("{}/repos/{owner}/{repo}/issues/{number}", self.api_base);
        let val = self
            .mutate(reqwest::Method::PATCH, &url, &json!({ "state": state }))
            .await?;
        Ok(parse_github_issue(&val, &format!("{owner}/{repo}")))
    }

    async fn mutate(
        &self,
        method: reqwest::Method,
        url: &str,
        payload: &Value,
    ) -> Result<Value, ScmError> {
        let mut req = self
            .http
            .request(method, url)
            .header(ACCEPT, "application/vnd.github+json")
            .header(CONTENT_TYPE, "application/json")
            .header(USER_AGENT, DEFAULT_USER_AGENT)
            .json(payload);
        if let Some(ref tok) = self.bearer_token {
            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| ScmError::Forge(format!("github request {url} failed: {e}")))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| ScmError::Forge(format!("github body read {url} failed: {e}")))?;
        if !status.is_success() {
            let text = String::from_utf8_lossy(&bytes);
            return Err(ScmError::Forge(format!(
                "github request {url} returned HTTP {status}: {text}"
            )));
        }
        serde_json::from_slice(&bytes)
            .map_err(|e| ScmError::Forge(format!("github json decode {url} failed: {e}")))
    }
}

fn build_http_client() -> Result<reqwest::Client, ScmError> {
    reqwest::Client::builder()
        .user_agent(DEFAULT_USER_AGENT)
        .build()
        .map_err(|e| ScmError::Forge(format!("failed to build HTTP client: {e}")))
}

fn value_to_id_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Null | Value::Bool(_) | Value::Array(_) | Value::Object(_) => v.to_string(),
    }
}

fn str_field(val: &Value, key: &str) -> String {
    val.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn parse_trailing_number(key: &str) -> u64 {
    key.rsplit('-')
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
}

fn parse_linear_issue(val: &Value) -> IssueSummary {
    let identifier = str_field(val, "identifier");
    let number = val
        .get("number")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| parse_trailing_number(&identifier));
    let repo_key = val
        .pointer("/team/key")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| identifier.split('-').next().unwrap_or_default().to_owned());
    let state = val
        .pointer("/state/name")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_owned();
    let author = val
        .pointer("/creator/name")
        .or_else(|| val.pointer("/creator/email"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let labels = val
        .pointer("/labels/nodes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.get("name").and_then(Value::as_str).map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();

    IssueSummary {
        id: str_field(val, "id"),
        tracker_id: "linear".to_owned(),
        repo_key,
        number,
        title: str_field(val, "title"),
        body: val
            .get("description")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        state,
        author,
        labels,
        html_url: val.get("url").and_then(Value::as_str).map(ToOwned::to_owned),
        updated_at_ms: now_ms(),
    }
}

fn parse_jira_issue(val: &Value, base_url: &str) -> IssueSummary {
    let key = str_field(val, "key");
    let fields = val.get("fields").unwrap_or(&Value::Null);
    let repo_key = fields
        .pointer("/project/key")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| key.split('-').next().unwrap_or_default().to_owned());
    let description = fields.get("description").and_then(|d| {
        if let Some(s) = d.as_str() {
            Some(s.to_owned())
        } else {
            extract_adf_text(d)
        }
    });
    let state = fields
        .pointer("/status/name")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_owned();
    let author = fields
        .pointer("/creator/displayName")
        .or_else(|| fields.pointer("/creator/emailAddress"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let labels = fields
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    IssueSummary {
        id: str_field(val, "id"),
        tracker_id: "jira".to_owned(),
        repo_key,
        number: parse_trailing_number(&key),
        title: str_field(fields, "summary"),
        body: description,
        state,
        author,
        labels,
        html_url: (!key.is_empty()).then(|| format!("{base_url}/browse/{key}")),
        updated_at_ms: now_ms(),
    }
}

fn parse_github_issue(val: &Value, repo_key: &str) -> IssueSummary {
    let id = val
        .get("id")
        .map(value_to_id_string)
        .unwrap_or_default();
    let labels = val
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.get("name").and_then(Value::as_str).map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();

    IssueSummary {
        id,
        tracker_id: "github".to_owned(),
        repo_key: repo_key.to_owned(),
        number: val.get("number").and_then(Value::as_u64).unwrap_or(0),
        title: str_field(val, "title"),
        body: val.get("body").and_then(Value::as_str).map(ToOwned::to_owned),
        state: str_field(val, "state"),
        author: val
            .pointer("/user/login")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        labels,
        html_url: val
            .get("html_url")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        updated_at_ms: now_ms(),
    }
}

fn adf_document(text: &str) -> Value {
    json!({
        "type": "doc",
        "version": 1,
        "content": [
            {
                "type": "paragraph",
                "content": [
                    { "type": "text", "text": text }
                ]
            }
        ]
    })
}

fn extract_adf_text(val: &Value) -> Option<String> {
    let mut parts = Vec::new();
    collect_adf_text(val, &mut parts);
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" "))
    }
}

fn collect_adf_text(val: &Value, out: &mut Vec<String>) {
    if let Some(t) = val.get("text").and_then(Value::as_str)
        && !t.is_empty()
    {
        out.push(t.to_owned());
    }
    if let Some(content) = val.get("content").and_then(Value::as_array) {
        for child in content {
            collect_adf_text(child, out);
        }
    }
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    #[derive(Clone, Debug)]
    struct RecordedRequest {
        request_line: String,
        headers: String,
        body: String,
    }

    async fn spawn_mock_server(
        responses: Vec<(u16, String)>,
    ) -> (String, Arc<Mutex<Vec<RecordedRequest>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let rec_clone = Arc::clone(&recorded);

        tokio::spawn(async move {
            for (status, resp_body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = Vec::with_capacity(4096);
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    let n = stream.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break None;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break Some(pos + 4);
                    }
                };
                let Some(end) = header_end else { continue };
                let header_str = String::from_utf8_lossy(&buf[..end]).into_owned();
                let content_len = header_str
                    .lines()
                    .find_map(|l| {
                        let lower = l.to_ascii_lowercase();
                        lower
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                while buf.len() - end < content_len {
                    let n = stream.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body_end = (end + content_len).min(buf.len());
                let body_str = String::from_utf8_lossy(&buf[end..body_end]).into_owned();
                let request_line = header_str.lines().next().unwrap_or_default().to_owned();
                rec_clone.lock().unwrap().push(RecordedRequest {
                    request_line,
                    headers: header_str.to_ascii_lowercase(),
                    body: body_str,
                });

                let reason = if status >= 400 { "Error" } else { "OK" };
                let http_resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                stream.write_all(http_resp.as_bytes()).await.unwrap();
            }
        });

        (format!("http://{addr}"), recorded)
    }

    #[tokio::test]
    async fn linear_graphql_client_roundtrip() {
        let list_resp = json!({
            "data": {
                "issues": {
                    "nodes": [{
                        "id": "lin-1",
                        "identifier": "ENG-42",
                        "number": 42,
                        "title": "Wire Linear GraphQL",
                        "description": "Add live client",
                        "url": "https://linear.app/acme/issue/ENG-42",
                        "state": { "name": "In Progress" },
                        "creator": { "name": "Alice" },
                        "team": { "key": "ENG" },
                        "labels": { "nodes": [{ "name": "backend" }] }
                    }]
                }
            }
        });
        let states_resp = json!({
            "data": {
                "workflowStates": {
                    "nodes": [{
                        "id": "st-1",
                        "name": "Done",
                        "type": "completed",
                        "color": "#00ff00",
                        "position": 3.0
                    }]
                }
            }
        });

        let (base_url, recorded) = spawn_mock_server(vec![
            (200, list_resp.to_string()),
            (200, states_resp.to_string()),
        ])
        .await;

        let client = LinearClient::with_endpoint("lin_api_secret", format!("{base_url}/graphql"))
            .unwrap();
        let issues = client.list_issues(Some("ENG"), 25).await.unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].id, "lin-1");
        assert_eq!(issues[0].repo_key, "ENG");
        assert_eq!(issues[0].number, 42);
        assert_eq!(issues[0].state, "In Progress");
        assert_eq!(issues[0].labels, vec!["backend"]);

        let states = client.list_workflow_states(Some("team-1")).await.unwrap();
        assert_eq!(states.len(), 1);
        assert_eq!(states[0].name, "Done");
        assert_eq!(states[0].state_type, "completed");
        assert_eq!(states[0].position, Some(3));

        let reqs = recorded.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].request_line.starts_with("POST /graphql "));
        assert!(reqs[0].headers.contains("authorization: lin_api_secret"));
        assert!(reqs[0].body.contains("ListIssues"));
        assert!(reqs[1].body.contains("ListWorkflowStates"));
    }

    #[tokio::test]
    async fn jira_rest_v3_client_roundtrip() {
        let search_resp = json!({
            "issues": [{
                "id": "10001",
                "key": "FALQ-7",
                "fields": {
                    "summary": "Ship Jira v3 client",
                    "description": {
                        "type": "doc",
                        "version": 1,
                        "content": [{
                            "type": "paragraph",
                            "content": [{ "type": "text", "text": "REST v3 search/jql" }]
                        }]
                    },
                    "status": { "name": "Open" },
                    "creator": { "displayName": "Bob" },
                    "project": { "key": "FALQ" },
                    "labels": ["scm"]
                }
            }]
        });
        let comment_resp = json!({ "id": "cmt-99" });

        let (base_url, recorded) = spawn_mock_server(vec![
            (200, search_resp.to_string()),
            (201, comment_resp.to_string()),
            (204, String::new()),
        ])
        .await;

        let client = JiraClient::new(
            &base_url,
            JiraAuth::Basic {
                email: "bob@example.com".to_owned(),
                api_token: "tok123".to_owned(),
            },
        )
        .unwrap();

        let found = client.search_issues("project = FALQ", 10).await.unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "10001");
        assert_eq!(found[0].number, 7);
        assert_eq!(found[0].repo_key, "FALQ");
        assert_eq!(found[0].body.as_deref(), Some("REST v3 search/jql"));
        assert_eq!(found[0].author, "Bob");

        let cmt_id = client.add_comment("FALQ-7", "Looks good").await.unwrap();
        assert_eq!(cmt_id, "cmt-99");

        client.transition_issue("FALQ-7", "31").await.unwrap();

        let reqs = recorded.lock().unwrap();
        assert_eq!(reqs.len(), 3);
        assert!(reqs[0].request_line.starts_with("POST /rest/api/3/search/jql "));
        assert!(reqs[0].headers.contains("authorization: basic "));
        assert!(reqs[1].request_line.starts_with("POST /rest/api/3/issue/FALQ-7/comment "));
        assert!(reqs[1].body.contains("Looks good"));
        assert!(reqs[2].request_line.starts_with("POST /rest/api/3/issue/FALQ-7/transitions "));
    }
}
