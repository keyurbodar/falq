import { useAtomValue } from "@effect/atom-react";
import {
  defaultWorkflowListTab,
  groupWorkflowRuns,
  listedWorkflowRuns,
  workflowQuestionKinds,
  workflowRunAsksKind,
  workflowRunLists,
  workflowRunNow,
  workflowRunState,
  type WorkflowListTab,
  type WorkflowRunNode,
} from "@falq/client-runtime/workflows";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import type { WorkflowRunsSnapshot } from "@falq/contracts/workflow";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { mobileExtensionHost } from "../../falq/mobileExtensions.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { platformFetch } from "../../platform/globals.ts";
import { useSelectedSplitDetail } from "../../navigation/rootNavigation.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { forgeEnvironmentsAtom } from "../../state/forge.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import { useForgeListTitle } from "../forge/forgeList.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { WorkflowChip, workflowQueryError, workflowToneColor } from "./WorkflowStepCard.tsx";
import { useWorkflowSubjectOpener, workflowSubjectLine } from "./WorkflowSubject.tsx";

const TABS = [
  {
    value: "needs-you",
    label: msg({ context: "tab, workflow runs waiting on the user" })`Needs you`,
  },
  { value: "running", label: msg({ context: "tab, workflow runs under way" })`Running` },
  { value: "all", label: msg({ context: "tab, all workflow runs" })`All` },
] as const satisfies ReadonlyArray<{
  readonly value: WorkflowListTab;
  readonly label: string | Msg;
}>;

const NOTHING: Record<WorkflowListTab, string> = {
  "needs-you": msg("Nothing waits on you."),
  running: msg("Nothing is running."),
  all: msg("No runs yet."),
};

const TAB_ORDER: ReadonlyArray<WorkflowListTab> = ["needs-you", "running", "all"];

const needsYouSources = (snapshots: ReadonlyArray<WorkflowRunsSnapshot>) =>
  snapshots.map((snapshot) => ({
    workflows: snapshot.workflows,
    nodes: workflowRunLists(
      groupWorkflowRuns(
        snapshot.workflows,
        listedWorkflowRuns(snapshot.runs, false).runs,
        snapshot.questions,
      ),
    )["needs-you"],
  }));

function FilterChip(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        height: 32,
        paddingLeft: 12,
        paddingRight: 12,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
      }}
      style={{
        background: props.selected ? theme.primary : theme.subtle,
        borderColor: props.selected ? theme.primary : theme.subtle,
        cornerRadius: 16,
      }}
    >
      <Text
        fontSize={12}
        fontWeight="medium"
        color={props.selected ? theme.primaryForeground : theme.muted}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function RunRow(props: {
  readonly node: WorkflowRunNode;
  readonly selected?: boolean;
  readonly onOpen: () => void;
  readonly onOpenSubject: (() => void) | null;
}) {
  const { run } = props.node;
  const theme = useTheme();
  const m = useMessages();
  const state = workflowRunState(props.node, m);
  return (
    <View>
      <Pressable
        onPress={props.onOpen}
        layout={{ gap: 4, paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 12 }}
        style={props.selected === true ? { background: theme.subtle } : undefined}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <WorkflowChip name={run.workflow} />
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {run.workflow}
          </Text>
          <Text fontSize={12} fontWeight="medium" color={workflowToneColor(theme, state.tone)}>
            {state.word}
          </Text>
        </View>
        <Text
          fontSize={15}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {run.title}
        </Text>
        {run.subject === undefined ? null : props.onOpenSubject === null ? (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
            {workflowSubjectLine(run.subject)}
          </Text>
        ) : (
          <Pressable
            onPress={props.onOpenSubject}
            layout={{ alignSelf: "flex-start", paddingTop: 2, paddingBottom: 2 }}
          >
            <Text fontSize={12} color={theme.primaryText} numberOfLines={1} iosRenderer="label">
              {workflowSubjectLine(run.subject)}
            </Text>
          </Pressable>
        )}
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {workflowRunNow(props.node, m)}
          </Text>
          <RelativeTimeText timestamp={run.updatedAt} fontSize={12} color={theme.muted} />
        </View>
      </Pressable>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
    </View>
  );
}

function EnvironmentRuns(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly snapshot: WorkflowRunsSnapshot;
  readonly tab: WorkflowListTab;
  readonly kind: string | null;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const selectedSplitDetail = useSelectedSplitDetail("PullRequests");
  const selectedRunKey =
    splitRole === "sidebar" &&
    selectedSplitDetail?.name === "WorkflowRun" &&
    typeof selectedSplitDetail.params.environmentId === "string" &&
    typeof selectedSplitDetail.params.runId === "string"
      ? `${selectedSplitDetail.params.environmentId}:${selectedSplitDetail.params.runId}`
      : null;
  const theme = useTheme();
  const m = useMessages();
  const subjectOpener = useWorkflowSubjectOpener(props.environmentId);
  const [showSkipped, setShowSkipped] = useState(false);
  const { snapshot, tab } = props;
  const visible = listedWorkflowRuns(snapshot.runs, showSkipped);
  const inTab = workflowRunLists(
    groupWorkflowRuns(snapshot.workflows, visible.runs, snapshot.questions),
  )[tab];
  const kind = tab === "needs-you" ? props.kind : null;
  const listed =
    kind === null
      ? inTab
      : inTab.filter((node) => workflowRunAsksKind(snapshot.workflows, node, kind));
  return (
    <View>
      {props.label === null ? null : (
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.muted}
          layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 4 }}
        >
          {props.label}
        </Text>
      )}
      {listed.length === 0 ? (
        <Text
          fontSize={14}
          color={theme.muted}
          textAlign="center"
          layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 24, paddingBottom: 24 }}
        >
          {kind === null ? m(NOTHING[tab]) : m(msg("No questions of this kind wait on you."))}
        </Text>
      ) : (
        listed.map((node) => (
          <RunRow
            key={node.run.runId}
            node={node}
            selected={selectedRunKey === `${props.environmentId}:${node.run.runId}`}
            onOpenSubject={node.run.subject === undefined ? null : subjectOpener(node.run.subject)}
            onOpen={() =>
              selectSplitDetail<DetailRoutes, "WorkflowRun">(navigation, splitRole, "WorkflowRun", {
                environmentId: props.environmentId,
                runId: node.run.runId,
                title: node.run.workflow,
              })
            }
          />
        ))
      )}
      {tab === "all" && visible.skipped > 0 ? (
        <Pressable
          onPress={() => setShowSkipped((current) => !current)}
          layout={{ alignItems: "center", paddingTop: 16, paddingBottom: 16 }}
        >
          <Text fontSize={12} color={theme.muted}>
            {showSkipped
              ? m(msg("Hide skipped"))
              : m(msg`Show ${{ count: visible.skipped }} skipped`)}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * apps/mobile's WorkflowsScreen: what waits on you first, across every connected environment.
 * Pass `standalone` when pushed directly so it renders a plain title instead of the Forge switcher.
 */
export function WorkflowsScreen(props?: { readonly standalone?: boolean }) {
  const theme = useTheme();
  const listBottomPadding = useListBottomPadding(28);
  const m = useMessages();
  const forgeTitle = useForgeListTitle("workflows");
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const [tab, setTab] = useState<WorkflowListTab | null>(null);
  const live = useAtomValue(
    serverEnvironment.workflowsLiveAcross(
      JSON.stringify(environments.map((environment) => environment.environmentId)),
    ),
  );
  const preferences = useAtomValue(preferencesAtom);
  const [startingWorkflow, setStartingWorkflow] = useState(false);

  const openStartWorkflowSheet = async () => {
    if (startingWorkflow) return;
    const conn = mobileExtensionHost.getLastConnection();
    const base = conn?.httpBaseUrl.trim().replace(/\/+$/, "");
    if (!conn || !base) {
      alert(mNow(msg("Not connected")), mNow(msg("Connect to a Falq server to start a workflow.")));
      return;
    }
    setStartingWorkflow(true);
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json",
      };
      const token = conn.bearerToken?.trim();
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const fetcher = conn.fetchFn ?? platformFetch;
      const res = await fetcher(`${base}/api/v1/workflows/definitions`, {
        method: "GET",
        headers,
      });
      if (!res.ok) {
        alert(
          mNow(msg("Couldn't load workflows")),
          mNow(msg`Server returned status ${{ status: res.status }}.`),
        );
        return;
      }
      const payload: unknown = await res.json();
      const rawDefs = Array.isArray(payload)
        ? payload
        : typeof payload === "object" &&
            payload !== null &&
            Array.isArray((payload as Record<string, unknown>).definitions)
          ? ((payload as Record<string, unknown>).definitions as unknown[])
          : typeof payload === "object" &&
              payload !== null &&
              Array.isArray((payload as Record<string, unknown>).workflows)
            ? ((payload as Record<string, unknown>).workflows as unknown[])
            : [];
      const definitions = rawDefs
        .map((item) => {
          if (typeof item === "string") return { name: item, title: item };
          if (typeof item === "object" && item !== null) {
            const rec = item as Record<string, unknown>;
            const name = typeof rec.name === "string" ? rec.name.trim() : "";
            if (!name) return null;
            const desc = typeof rec.description === "string" ? rec.description.trim() : "";
            return { name, title: desc ? `${name} — ${desc}` : name };
          }
          return null;
        })
        .filter((item): item is { readonly name: string; readonly title: string } => item !== null);
      if (definitions.length === 0) {
        alert(
          mNow(msg("No workflow definitions")),
          mNow(msg("No runnable workflow definitions were found on this server.")),
        );
        return;
      }
      const pickedIndex = await chooseOption(
        mNow(msg("Start workflow")),
        definitions.map((def) => ({ title: def.title, selected: false })),
      );
      const picked = definitions[pickedIndex];
      if (!picked) return;
      const startRes = await fetcher(
        `${base}/api/v1/workflows/${encodeURIComponent(picked.name)}/start`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        },
      );
      if (!startRes.ok) {
        alert(
          mNow(msg("Couldn't start workflow")),
          mNow(msg`Server returned status ${{ status: startRes.status }}.`),
        );
      } else {
        alert(mNow(msg("Workflow started")), picked.name);
      }
    } catch (error) {
      alert(
        mNow(msg("Couldn't start workflow")),
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setStartingWorkflow(false);
    }
  };

  const navBar = (
    <NavigationBar
      title={
        props?.standalone
          ? { text: m(msg({ context: "navigation tab, durable workflow runs" })`Workflows`) }
          : forgeTitle
      }
      actions={{
        items: [
          {
            id: "start-workflow",
            title: m(msg("Start workflow")),
            systemImage: "play.circle",
          },
        ],
        onSelect: (id) => {
          if (id === "start-workflow") void openStartWorkflowSheet();
        },
      }}
      railCompose={!props?.standalone}
    />
  );

  if (environments.length === 0) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        {navBar}
        <ListMessage
          icon="point.3.connected.trianglepath.dotted"
          title={m(msg("No environment connected"))}
          detail={m(msg("Connect an environment to see its workflow runs."))}
        />
      </View>
    );
  }

  const sections = environments.map((environment) => {
    const result = live.find((entry) => entry.environmentId === environment.environmentId)?.result;
    return {
      environment,
      snapshot: result === undefined ? null : Option.getOrNull(AsyncResult.value(result)),
      error: result?._tag === "Failure" ? workflowQueryError(result.cause, m) : null,
    };
  });
  const withRuns = sections.flatMap(({ environment, snapshot }) =>
    snapshot !== null && snapshot.runs.length > 0 ? [{ environment, snapshot }] : [],
  );
  const settled = sections.every(({ snapshot, error }) => snapshot !== null || error !== null);
  const opening =
    TAB_ORDER.find((candidate) =>
      withRuns.some(
        ({ snapshot }) =>
          defaultWorkflowListTab(
            groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
          ) === candidate,
      ),
    ) ?? "all";
  const shown = tab ?? opening;
  const kind = shown === "needs-you" ? preferences.workflowQuestionKind : null;
  const kinds =
    shown === "needs-you"
      ? workflowQuestionKinds(needsYouSources(withRuns.map(({ snapshot }) => snapshot)), kind)
      : [];
  const pickKind = (next: string | null) => {
    setTab("needs-you");
    void savePreferences({ workflowQuestionKind: next });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {navBar}
      {withRuns.length === 0 && settled ? (
        <ListMessage
          icon="point.3.connected.trianglepath.dotted"
          title={m(msg("No workflow runs yet"))}
          detail={m(
            msg(
              "A workflow ties agents, code, schedules and questions to you into one run that survives restarts. Write one on your computer, under Workflows, then Definitions.",
            ),
          )}
        />
      ) : (
        <ScrollPage paddingBottom={listBottomPadding}>
          {sections.flatMap(({ environment, snapshot, error }) =>
            snapshot === null && error !== null
              ? [
                  <Text
                    key={`error:${environment.environmentId}`}
                    fontSize={13}
                    color={theme.danger}
                    numberOfLines={0}
                    layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 10, paddingBottom: 6 }}
                  >
                    {environments.length > 1 ? `${environment.label}: ${error}` : error}
                  </Text>,
                ]
              : [],
          )}
          {withRuns.length > 0 ? (
            <>
              <View
                key="tabs"
                layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 8 }}
              >
                <SegmentedControl
                  options={TABS.map((option) => ({ ...option, label: m(option.label) }))}
                  selected={shown}
                  onSelect={setTab}
                />
              </View>
              {kinds.length === 0 ? null : (
                <ScrollView
                  key="kinds"
                  layout={{ flex: undefined, flexDirection: "row", height: 40 }}
                >
                  <ScrollViewContent
                    layout={{
                      flexDirection: "row",
                      gap: 8,
                      paddingLeft: 20,
                      paddingRight: 20,
                      paddingBottom: 8,
                    }}
                  >
                    <FilterChip
                      label={m(
                        msg({ context: "filter, every kind of workflow question" })`All kinds`,
                      )}
                      selected={kind === null}
                      onPress={() => pickKind(null)}
                    />
                    {kinds.map((candidate) => (
                      <FilterChip
                        key={candidate.kind}
                        label={`${
                          candidate.label ??
                          m(msg({ context: "workflow questions that have no kind" })`Other`)
                        } ${candidate.count}`}
                        selected={kind === candidate.kind}
                        onPress={() => pickKind(candidate.kind)}
                      />
                    ))}
                  </ScrollViewContent>
                </ScrollView>
              )}
              {withRuns.map(({ environment, snapshot }) => (
                <EnvironmentRuns
                  key={environment.environmentId}
                  environmentId={environment.environmentId}
                  label={environments.length > 1 ? environment.label : null}
                  snapshot={snapshot}
                  tab={shown}
                  kind={kind}
                />
              ))}
            </>
          ) : null}
        </ScrollPage>
      )}
    </View>
  );
}
