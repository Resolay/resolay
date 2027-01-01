import {
  at,
  describes,
  type Evidence,
  field,
  numberAt,
  type Step,
  stringAt,
  tuple,
  type Value,
  valueIs,
} from "./formal-witness.ts";

export type Inventory = {
  actions: readonly string[];
  invariants: readonly string[];
};

export const inventory = {
  handoff: {
    actions: [
      "requestPatch",
      "lockPatchMembers",
      "lockTaskForPatch",
      "commitPatch",
      "beginDeparture",
      "commitDeparture",
    ],
    invariants: [
      "holderMatchesAssignment",
      "delegateDiffersFromAssignee",
      "departedDelegateCleared",
      "assignmentEventsMatchChanges",
      "handoffNoteRequiresChange",
      "patchResultMatchesRequest",
    ],
  },
  "handoff-suspension": {
    actions: [
      "requestReturn",
      "holdReturn",
      "commitReturn",
      "holdSuspension",
      "commitSuspension",
    ],
    invariants: ["returnUsesCommittedSuspension"],
  },
  "event-log": {
    actions: [
      "beginWrite",
      "allocateSeq",
      "insertEvents",
      "commitWrite",
      "rollbackWrite",
      "beginPoll",
      "finishPoll",
      "skipPastHead",
      "beginFanOut",
      "commitFanOut",
      "rollbackFanOut",
      "startDeliverySearch",
      "replayDelivery",
      "claimDelivery",
      "beginRenewal",
      "renewDelivery",
      "checkBeforeSetup",
      "checkSendBudget",
      "sendDelivery",
      "receiveResponse",
      "destroyUnwrittenRequest",
      "handleSendRefusal",
      "expireClaim",
      "pauseBeyondMargin",
      "makeRetryDue",
      "recordDelivery",
    ],
    invariants: [
      "gaplessCommitOrder",
      "pollingReadsEachEligibleEventOnce",
      "fanOutCursorsMatchBatch",
      "noCommittedEventLost",
      "predecessorsMatchCommittedEvents",
      "failedRenewalPreventsSend",
      "sendApprovalPreservesLeaseReserve",
      "staleOutcomePreservesCurrentClaim",
      "failedDeliveryReturnsToRetry",
      "acknowledgedDeliveryIsRecorded",
      "retryKeepsEventIdentity",
      "distinctAttemptsRequireRetryOrReplay",
      "deliveredOnlyWithRetry",
    ],
  },
  graph: {
    actions: [
      "chooseGraph",
      "requestLink",
      "checkLink",
      "checkMixedBlocking",
      "commitLink",
    ],
    invariants: [
      "blockingGraphAcyclic",
      "parentGraphAcyclic",
      "linkRefusalsMatchGraph",
      "linkWritesMatchRequest",
      "topologicalOrderCoversTasks",
    ],
  },
  "github-links": {
    actions: ["beginRead", "commitLink", "removeLink", "addLink", "changeList"],
    invariants: ["removedLinkStaysAway"],
  },
  "github-status": {
    actions: [
      "changeOnGitHub",
      "beginRead",
      "storeRead",
      "removeSecondLink",
      "loseSecondRepository",
      "setStatusByHand",
    ],
    invariants: [
      "stageFollowsEveryLink",
      "taskWaitsForEveryMerge",
      "handStatusStays",
      "currentRuleApplies",
    ],
  },
  headers: {
    actions: [
      "requestUpdate",
      "commitUpdate",
      "readSubscription",
      "sendRequest",
      "recordFailure",
    ],
    invariants: ["headersMatchRequestUrl", "onlyCurrentReceiverDisables"],
  },
  "in-flight": {
    actions: ["beginPass", "claimDue", "finishSend"],
    invariants: ["placesStayBounded", "laterBatchWaitsForEarlier"],
  },
  "chat-claims": {
    actions: [
      "fanOutNotice",
      "queuePing",
      "beginClaim",
      "commitClaim",
      "finishSend",
    ],
    invariants: ["oneMessageAtATime"],
  },
  "filter-focus": {
    actions: ["removeRow", "pressEscape", "settleList", "closeMenu"],
    invariants: ["closedMenuReturnsFocus"],
  },
  "audit-access": {
    actions: [
      "checkWhileDenied",
      "restoreAccess",
      "returnToPage",
      "finishRead",
    ],
    invariants: ["returnRevalidatesAccess"],
  },
  "audit-denial": {
    actions: [
      "receiveDenial",
      "requestAnotherFilter",
      "finishEarlierCheck",
      "finishFilterRead",
    ],
    invariants: ["newerFilterReadCanFinish"],
  },
  "lead-focus": {
    actions: ["openMenu", "pressArrow", "arrivePeople", "closeMenu"],
    invariants: ["currentLeadFocus"],
  },
  "latest-update-focus": {
    actions: [
      "pressEscape",
      "focusSearch",
      "blurTrigger",
      "removeLastUpdate",
      "focusAnotherProject",
      "finishRemoval",
      "postAgain",
    ],
    invariants: ["latestUpdateFocus"],
  },
  "inbox-action-focus": {
    actions: ["receiveAnswer", "loadMarkdown", "focusTitle"],
    invariants: ["focusFollowsTheLatestAction"],
  },
  "team-picker-focus": {
    actions: [
      "refresh",
      "saveTitle",
      "tabToAdd",
      "pressEscape",
      "conflict412",
      "receiveDirectory",
      "receiveDetail",
      "finishRetry",
      "transfer",
      "blurOther",
    ],
    invariants: ["teamPickerFocus"],
  },
  "inbox-pager-focus": {
    actions: ["moveFocus", "archiveNeighbor", "receiveList", "activate"],
    invariants: ["pagerRespectsFocusAndDestination"],
  },
  "undo-after-archive-focus": {
    actions: ["startUndo", "finishArchive", "finishUndo"],
    invariants: ["undoRestoresFocus"],
  },
  "inbox-return-focus": {
    actions: ["notify", "openLast", "confirmArchive", "goBack", "finishRead"],
    invariants: ["keepsNeighborFocused"],
  },
  "inbox-return-scroll": {
    actions: ["scrollInbox", "noticeScroll", "openTask", "returnToInbox"],
    invariants: ["restoresInboxPosition"],
  },
  "peek-departure": {
    actions: ["removeRow", "answerOpeningRead", "answerDepartureRead"],
    invariants: ["departureUsesItsOwnAnswer"],
  },
  "comment-visit": {
    actions: ["chooseResult", "receiveLiveComment", "receiveDeletion"],
    invariants: ["onlyCurrentVisitFocuses"],
  },
  "comment-send": {
    actions: ["sendFirst", "confirmFirst", "receiveTimeline", "sendSecond"],
    invariants: ["secondCommentCanSend"],
  },
  "view-filter-save": {
    actions: [
      "publishDisplay",
      "changeViewElsewhere",
      "saveFilter",
      "receiveDisplay",
      "writeFilter",
    ],
    invariants: ["filterSaveAccountsForOwnPublish"],
  },
  "view-save-entry": {
    actions: [
      "chooseDisplay",
      "backToSavedEntry",
      "backToSameAddress",
      "openNewerFilter",
      "openTask",
      "finishOpeningTask",
      "replaceSession",
      "refuseSave",
      "finishSave",
    ],
    invariants: ["saveClearsOnlyItsDraft"],
  },
  "workspace-view-migration": {
    actions: [
      "requestExclusiveLock",
      "timeoutLockAttempt",
      "startReadAfterTimeout",
      "retryExclusiveLock",
      "releaseReader",
    ],
    invariants: ["readFinishesBeforeReaderRelease"],
  },
  "command-highlight": {
    actions: ["receiveTasks", "loseTeam", "typeQuery", "pressArrow"],
    invariants: ["lostHighlightStaysCleared"],
  },
  "compose-holder": {
    actions: [
      "chooseAssignee",
      "clearAssignee",
      "findHolder",
      "excludeHolder",
      "requestCreate",
    ],
    invariants: ["holderFollowsChoiceAndEligibility"],
  },
  "view-display": {
    actions: [
      "beginRead",
      "finishRead",
      "saveBoard",
      "publishSave",
      "observeView",
      "confirmSave",
    ],
    invariants: ["confirmedBoardStays"],
  },
  "open-task-read": {
    actions: [
      "arrive",
      "show",
      "leave",
      "returnToPage",
      "startChange",
      "finishChange",
      "send",
      "settle",
    ],
    invariants: [
      "oneReadAtATime",
      "readOnlyShown",
      "successfulReadSentOnce",
      "noReadDuringChange",
    ],
  },
  "inbox-pending-read": {
    actions: ["markRead", "refresh", "settle"],
    invariants: ["pendingReadStays"],
  },
  "inbox-task-write-order": {
    actions: ["markRead", "markUnread", "settle"],
    invariants: ["lastChoiceWins"],
  },
  "inbox-write-burst": {
    actions: [
      "enqueue",
      "settle",
      "requestUndo",
      "finishUndo",
      "startRead",
      "answerRead",
    ],
    invariants: [
      "visibleRowsMatchWrites",
      "oneRefreshPerDrain",
      "undoWaitsForArchive",
    ],
  },
  "notification-poll": {
    actions: ["publish", "fanOut", "look", "read"],
    invariants: ["settledPageHasNotifications"],
  },
  "inbox-archive-read": {
    actions: [
      "archiveElsewhere",
      "makeIneligible",
      "beginArchiveRead",
      "archiveRead",
      "undoArchiveRead",
    ],
    invariants: ["undoMatchesBulkArchive", "archiveReadKeepsIneligible"],
  },
  "inbox-restore": {
    actions: ["arrive", "viewGroup", "archiveViewed", "restore"],
    invariants: ["restoreMatchesArchive"],
  },
  "mention-answers": {
    actions: [
      "mention",
      "beginAnswer",
      "commitAnswer",
      "beginFanOut",
      "commitFanOut",
    ],
    invariants: ["answeredMentionsAreRead", "openMentionsStayUnread"],
  },
  inbox: {
    actions: [
      "appendEvent",
      "beginNotificationFanOut",
      "commitNotificationFanOut",
      "viewInbox",
      "visitTask",
      "resolveNotificationId",
      "applyInboxChange",
      "expireSnoozes",
      "undoGiveBack",
    ],
    invariants: [
      "newArrivalsStayUnread",
      "readAllLeavesSnoozedGroups",
      "readMatchesView",
      "snoozeMatchesView",
      "viewUsesNewestShown",
      "unreadCountMatchesRows",
      "newestNotificationPerTask",
      "snoozedGroupsFollowAwakeRows",
      "undoneGiveBackIsRead",
    ],
  },
  "oauth-grant": {
    actions: [
      "checkApproval",
      "commitApproval",
      "exchangeCode",
      "refreshToken",
      "useAccessToken",
      "revokeGrant",
      "deactivateAgent",
      "reactivateAgent",
      "deactivateApprover",
      "demoteApprover",
      "restoreApprover",
      "disableClient",
    ],
    invariants: [
      "tokenActsAsGrantSubject",
      "endedGrantsStayEnded",
      "liveAgentGrantIsEntitled",
      "agentGrantNeedsChoice",
    ],
  },
  "manual-order-pointer": {
    actions: ["begin", "read", "markGap", "drop"],
    invariants: ["picturedGapStays"],
  },
  "manual-order": {
    actions: ["choose", "send", "answer"],
    invariants: ["acceptedMovesKeepTheirOrder"],
  },
  "repeated-writes": {
    actions: [
      "changeByOther",
      "choose",
      "readPage",
      "beginWrite",
      "send",
      "readLatest",
      "repeat",
    ],
    invariants: ["unseenChangeStays"],
  },
  "picker-writes": {
    actions: ["choose", "beginWrite", "finishWrite", "beginRead", "finishRead"],
    invariants: ["picksUseLatestSave"],
  },
  "comment-edits": {
    actions: [
      "passMillisecond",
      "showComment",
      "requestSave",
      "lockComment",
      "commitSave",
    ],
    invariants: ["unseenTextStays"],
  },
  "agent-page-reads": {
    actions: ["askForPage", "beginRead", "changeTask", "answerPage"],
    invariants: ["noRequestJoinsAnOlderRead"],
  },
  "agent-task-cursor": {
    actions: ["firstPage", "changeBoundaryStatus", "nextPage"],
    invariants: ["continuationKeepsItsBoundary"],
  },
  "saved-answers": {
    actions: [
      "startRequest",
      "readBody",
      "interruptBody",
      "endSession",
      "receive401",
      "denyTask",
      "runNextWrite",
    ],
    invariants: [
      "endedSessionAnswersStayDeleted",
      "laterAnswerIsNotReplaced",
      "queuedWritesCheckOrder",
      "completeAnswerSurvives",
      "lostPersonRequestShowsNothing",
      "refusalKeepsSession",
      "onlyDeniedTaskIsRemoved",
    ],
  },
  "team-saved-answers": {
    actions: ["startRead", "learnAboutDeletion", "restoreTeam", "finishRead"],
    invariants: ["deletedAnswersStayGone"],
  },
  "workspace-view-paging": {
    actions: [
      "tabToMore",
      "startRefresh",
      "pressMore",
      "finishRefresh",
      "finishPage",
      "failPage",
    ],
    invariants: ["pagingKeepsFocus"],
  },
  "workspace-view-reads": {
    actions: ["startPage", "loseTeam", "changeConditions", "finishPage"],
    invariants: ["onlyReadableTasksAppear", "onlyMatchingTasksAppear"],
  },
  "team-list-answers": {
    actions: [
      "selectSavedList",
      "receiveCurrentList",
      "switchAccount",
      "finishSavedList",
    ],
    invariants: [
      "savedListBelongsToCurrentAccount",
      "savedListDoesNotReplaceCurrent",
    ],
  },
  "sub-task-queue": {
    actions: [
      "enterTitle",
      "sendNext",
      "reachServer",
      "receiveAnswer",
      "loseAnswer",
      "sendAgain",
    ],
    invariants: [
      "noSubTaskIsMadeTwice",
      "everyTypedTitleIsAccountedFor",
      "titlesAreSavedInTheOrderTyped",
    ],
  },
  "unsent-text": {
    actions: [
      "confirmText",
      "copyTab",
      "sendText",
      "reachServer",
      "receiveAnswer",
      "loseAnswer",
      "reloadTab",
      "signInAsOther",
      "noticeOther",
      "forgetKeys",
    ],
    invariants: [
      "noTextIsSavedTwice",
      "noTextIsSavedAsAnother",
      "textsAreSavedInTheOrderConfirmed",
      "everyTextIsAccountedFor",
    ],
  },
  "text-delivery-result": {
    actions: ["send", "store", "loseAnswer", "loseAccess", "refuse"],
    invariants: ["aStoredTextIsNeverCalledUnsent"],
  },
  "project-text": {
    actions: [
      "changeProperty",
      "changeText",
      "save",
      "readAfterRefusal",
      "keepAfterSeeing",
    ],
    invariants: ["writesReplaceOnlyShownText"],
  },
  "project-drafts": {
    actions: [
      "writeElsewhere",
      "patch",
      "readAfterRefusal",
      "receiveSave",
      "discard",
      "loseSaveAnswer",
    ],
    invariants: [
      "confirmedProjectTextsAreCleared",
      "discardedProjectTextsStayCleared",
    ],
  },
  "task-updates": {
    actions: [
      "leaveStatusOut",
      "leaveCommentOut",
      "leaveVersionOut",
      "callTool",
      "editElsewhere",
      "reachServer",
      "receiveAnswer",
      "loseAnswer",
    ],
    invariants: ["noStepIsSavedTwice", "commentFollowsStatus"],
  },
  "initiative-creation": {
    actions: ["send", "arrive", "create"],
    invariants: ["oneCreationPerTag"],
  },
  "initiative-links": {
    actions: ["send", "save"],
    invariants: ["noStaleChange"],
  },
  "committed-placement": {
    actions: [
      "moveTeam",
      "leaveProject",
      "returnToProject",
      "changeLink",
      "rollback",
      "commit",
    ],
    invariants: ["lastCommittedPlacement"],
  },
  "task-moves": {
    actions: ["reserve", "commit", "rollback"],
    invariants: ["aliasesFollowCommitOrder"],
  },
  templates: {
    actions: ["requestTemplate", "commitTemplate"],
    invariants: ["teamHasRoom"],
  },
  "label-row-order": {
    actions: ["advance"],
    invariants: ["noDeadlock"],
  },
  "label-writes": {
    actions: ["chooseLabel", "saveLabel"],
    invariants: ["savedLabelsFollowChoices"],
  },
  "label-undo": {
    actions: ["addLabel", "send", "readLatest", "retry"],
    invariants: ["laterLabelsStay"],
  },
  "archive-undo": {
    actions: ["changeByOther", "send", "retry", "undo"],
    invariants: ["othersChangesStay"],
  },
  "workspace-views": {
    actions: ["openView", "loseTeam", "editTeam", "saveName"],
    invariants: ["untouchedTeamsStay"],
  },
  "favorite-moves": {
    actions: ["readList", "saveMove"],
    invariants: ["movesFollowOneAnother"],
  },
  "thread-resolution": {
    actions: [
      "beginResolve",
      "removeMember",
      "lockComment",
      "commitResolve",
      "lockForDelete",
      "commitDelete",
    ],
    invariants: [
      "resolutionChangesOnceOnLiveThread",
      "removedCallerCannotResolve",
    ],
  },
  "delegate-many": {
    actions: ["changeByOther", "send", "retry", "undo"],
    invariants: ["atMostOneDelegation", "concurrentHandoffsStay"],
  },
  visibility: {
    actions: [
      "lockHead",
      "readVisibility",
      "commitWrite",
      "beginChange",
      "lockHeadForChange",
      "commitChange",
      "fanOut",
      "pauseWebhook",
      "resumeWebhook",
      "replay",
    ],
    invariants: [
      "teamPublicMatchesLogOrder",
      "webhookQueuesPublicTimeAndChanges",
    ],
  },
  "team-purge": {
    actions: ["replaceDeletion", "restart", "addLink", "commitPart"],
    invariants: ["currentDeletionOnly", "noRemovalAcrossTeams", "finishOnce"],
  },
  "team-purge-lock-order": {
    actions: ["start", "advance"],
    invariants: ["purgeWorkersNeverDeadlock"],
  },
  "team-deletion": {
    actions: [
      "write",
      "removeTeam",
      "requestRestore",
      "reachDeadline",
      "purge",
      "restore",
    ],
    invariants: ["noLateWrite", "noDeadlock", "removalIsFinal"],
  },
  "team-confirmation": {
    actions: [
      "preview",
      "linkTasks",
      "assignLead",
      "addTeam",
      "removeTeam",
      "replaceProject",
      "confirm",
    ],
    invariants: ["deletedTeamHasNoBlockers", "deletedProjectMatchesPreview"],
  },
  "team-deletion-preview": {
    actions: ["beginPreview", "readCounts", "changeTeam", "readLinks"],
    invariants: ["previewMatchesSnapshot"],
  },
  "project-updates": {
    actions: ["beginPost", "loseAccessOrArchive", "lockProject", "commitPost"],
    invariants: ["projectWritableAtPost"],
  },
  "joinable-team-description": {
    actions: [
      "beginRead",
      "makePrivate",
      "updatePrivateDescription",
      "finishRead",
    ],
    invariants: ["privateDescriptionStaysPrivate"],
  },
  "team-writes": {
    actions: [
      "beginWrite",
      "lockTeam",
      "lockMembership",
      "commitDelegation",
      "lockTeamForChange",
      "commitChange",
      "join",
      "lockMembershipForRemoval",
      "commitRemoval",
    ],
    invariants: ["delegateCanReadTeam"],
  },
  "team-changes": {
    actions: [
      "holdMembership",
      "decide",
      "commitChange",
      "joinAsAdmin",
      "lockMembershipForRemoval",
      "lockMembershipForDemotion",
      "commitMembership",
    ],
    invariants: ["changeWrittenByTeamAdmin"],
  },
  "team-event-read": {
    actions: [
      "beginRead",
      "deleteTeam",
      "restoreTeam",
      "removeTeam",
      "finishRead",
      "queueOldEvent",
      "startSend",
    ],
    invariants: ["pageUsesOneSnapshot", "oldSendStartedBeforeDeletion"],
  },
  subscribers: {
    actions: [
      "beginSubscribe",
      "lockAccount",
      "lockMembership",
      "decide",
      "commitSubscribe",
      "lockAccountForChange",
      "commitAccountChange",
      "join",
      "lockMembershipForRemoval",
      "commitRemoval",
    ],
    invariants: ["subscribedPersonCouldRead"],
  },
  "content-read": {
    actions: [
      "checkAccess",
      "readContent",
      "moveTask",
      "removeMember",
      "makePrivate",
    ],
    invariants: ["contentOnlyReadWithAccess"],
  },
} satisfies Record<string, Inventory>;

type Model = keyof typeof inventory;
type Kind = "mutant" | "coverage" | "counterexample";
type Search =
  | {
      model: "event-log";
      branch: "log" | "first" | "later" | "first-replay" | "later-replay";
    }
  | {
      model: "inbox";
      branch: "alpha-alpha" | "alpha-beta" | "beta-alpha" | "beta-beta";
    };
export type Expected = {
  inventory: Inventory;
  allowPauseBeyondMargin?: true;
} & (
  | {
      minimumStates: number;
      search?: Search;
      singleWorker?: true;
      isolated?: true;
    }
  | {
      kind: Kind;
      model: Model;
      status: number;
      invariant: string;
      trace: readonly string[];
      evidence: readonly Evidence[];
      search?: Search;
      recordingWitnesses?: Record<RecordingPath, WitnessTrace>;
    }
);

export type RecordingPath = "http" | "post-connect";
type WitnessTrace = Pick<
  Extract<Expected, { kind: Kind }>,
  "trace" | "evidence"
>;

const eventLogWitnessSearch: Record<
  string,
  Extract<Search, { model: "event-log" }>["branch"]
> = {
  notFullPollReached: "log",
  notShortPollReached: "log",
  notEmptyPollReached: "log",
  notClaimReached: "later-replay",
  notFirstSendReached: "first",
  notRefusedRenewalReached: "first-replay",
  notSendAfterRenewalExpiryReached: "later-replay",
  notExpiredBudgetRefusedReached: "later-replay",
  notRenewalBudgetRefusalRetriesReached: "first-replay",
  notStaleRecordReached: "first-replay",
  notExpiryDuringHttpReached: "first-replay",
  notRetryReached: "first-replay",
  notReplayBeforeFanOutReached: "first-replay",
  notReplayAfterSuccessReached: "first",
  deliveredOnlyWithRetry: "first-replay",
};

function witness(
  kind: Kind,
  model: Model,
  invariant: string,
  calls: string,
  ...evidence: Evidence[]
): Extract<Expected, { kind: Kind }> {
  const base = inventory[model];
  const branch =
    kind !== "mutant" && model === "event-log"
      ? eventLogWitnessSearch[invariant]
      : undefined;
  return {
    kind,
    model,
    status: 12,
    invariant,
    inventory:
      kind === "coverage"
        ? { ...base, invariants: [...base.invariants, invariant] }
        : base,
    trace: calls.split(" "),
    evidence,
    ...(branch ? ({ search: { model: "event-log", branch } } as const) : {}),
  };
}

function mutant(
  model: Model,
  invariant: string,
  calls: string,
  ...evidence: Evidence[]
) {
  return witness("mutant", model, invariant, calls, ...evidence);
}

function recordingMutant(
  invariant: string,
  preSetup: string,
  http: string,
  postConnect: string,
  evidence: readonly Evidence[],
  ...httpEvidence: Evidence[]
) {
  const refusal = [
    valueIs("claims", "recorded", 0, "phase"),
    valueIs("claims", "failed", 0, "outcome"),
    describes("the refusal wrote no request", (last) =>
      tuple(field(last, "sent")).every((wire) => at(wire, "worker") === 1),
    ),
  ];
  return {
    ...mutant(
      "event-log",
      invariant,
      preSetup,
      ...evidence,
      ...refusal,
      valueIs("claims", false, 0, "setupStarted"),
    ),
    recordingWitnesses: {
      http: {
        trace: http.split(" "),
        evidence: [...evidence, ...httpEvidence],
      },
      "post-connect": {
        trace: postConnect.split(" "),
        evidence: [
          ...evidence,
          ...refusal,
          valueIs("claims", true, 0, "setupStarted"),
        ],
      },
    },
  };
}

function cover(
  model: Model,
  property: string,
  calls: string,
  ...evidence: Evidence[]
) {
  return witness(
    "coverage",
    model,
    `not${property}Reached`,
    calls,
    ...evidence,
  );
}

function lastWire(key: string, value: Value) {
  return valueIs("sent", value, -1, key);
}

function rowOf(step: Step) {
  return tuple(field(step, "deliveries")).find(
    (row) => numberAt(row, "seq") === numberAt(field(step, "deliverySearch")),
  );
}

const unchangedClaim = describes(
  "the durable row equals the snapshot taken before stale record",
  (last, before) =>
    rowOf(last) !== undefined &&
    JSON.stringify(rowOf(last)) === JSON.stringify(rowOf(before)),
);

const changedClaim = describes(
  "the durable attempt was overwritten by a stale record",
  (last, before) =>
    at(rowOf(last), "attempt") === 1 && at(rowOf(before), "attempt") === 0,
);

const claimed = describes(
  "the durable row retains the first claim's token",
  (last) =>
    rowOf(last) !== undefined &&
    numberAt(rowOf(last), "nextAttemptAt") ===
      numberAt(field(last, "claims"), 0, "token"),
);

const missingRetry = describes(
  "the failed delivery is still pending with its claim token",
  (last) =>
    at(rowOf(last), "state") === "pending" && claimed.matches(last, last, []),
);

const distinctPayloads = describes(
  "actual and expected payload IDs differ",
  (last) =>
    Number(field(last, "actualPayloadId")) >= 0 &&
    Number(field(last, "expectedPayloadId")) >= 0 &&
    field(last, "actualPayloadId") !== field(last, "expectedPayloadId"),
);

function patch(name: string) {
  return `requestPatch(*,"${name}") lockPatchMembers(*) lockTaskForPatch(*) commitPatch(*)`;
}

function afterView(change: string) {
  return `commitNotificationFanOut viewInbox(*,"${change}",*) commitNotificationFanOut applyInboxChange`;
}

function arrivalRows(before: Step, last: Step) {
  const request = field(before, "request");
  const viewed = Number(at(request, "viewed"));
  const task = at(request, "task");
  const rows = tuple(field(last, "rows"));
  return {
    viewed: rows.find((row) => at(row, "seq") === viewed),
    newer: rows.find(
      (row) =>
        Number(at(row, "seq")) > viewed &&
        (task === null || at(row, "task") === task),
    ),
    boundary: viewed,
    resolved: Number(at(request, "named", "seq")),
  };
}

const firstClaim = "startDeliverySearch(*) claimDelivery(0) beginRenewal(0)";
const initialSetup = `${firstClaim} renewDelivery(0,false) checkBeforeSetup(0)`;
const firstWrite = "checkSendBudget(0,false) sendDelivery(0)";
const initialSend = `${initialSetup} ${firstWrite}`;
const nextSetup =
  "claimDelivery(1) beginRenewal(1) renewDelivery(1,false) checkBeforeSetup(1)";
const nextSend = `${nextSetup} checkSendBudget(1,false) sendDelivery(1)`;
const staleInterleaving = `${initialSend} expireClaim(0) ${nextSend} recordDelivery(0)`;
const expiryDuringRenewal = `${firstClaim} expireClaim(0) renewDelivery(0,false)`;
const preSetupRefusal = `${firstClaim} renewDelivery(0,true) checkBeforeSetup(0) handleSendRefusal(0)`;
const expiredBeforeSetupCheck = `${firstClaim} renewDelivery(0,false) expireClaim(0) checkBeforeSetup(0) handleSendRefusal(0)`;
const postConnectRefusal = `${initialSetup} checkSendBudget(0,true) destroyUnwrittenRequest(0) handleSendRefusal(0)`;
const retry = `${initialSend} receiveResponse(0,"failed") recordDelivery(0) makeRetryDue ${nextSend}`;
const expiredWorkerSendsSecond = [
  valueIs("sent", 1, 0, "worker"),
  lastWire("worker", 0),
  lastWire("expiredAtSend", true),
  valueIs("sent", 1, 0, "attempt"),
  lastWire("attempt", 1),
  valueIs("liveOwner", 1),
  valueIs("received", [null, null]),
  describes(
    "both workers wrote the same event ID",
    (last) =>
      stringAt(field(last, "sent"), 0, "id") ===
      stringAt(field(last, "sent"), 1, "id"),
  ),
  describes(
    "the pending row retains worker 1's token and has no recorded attempt",
    (last) =>
      at(rowOf(last), "state") === "pending" &&
      at(rowOf(last), "attempt") === 0 &&
      numberAt(rowOf(last), "nextAttemptAt") ===
        numberAt(field(last, "claims"), 1, "token"),
  ),
];
const mixedPatch =
  'chooseGraph("mixed",true) requestLink("first","alpha",*) checkLink("first") checkMixedBlocking("first") commitLink("first")';

export const checks = {
  "formal/handoff.tla.ts": {
    inventory: inventory.handoff,
    minimumStates: 5000,
  },
  "formal/handoff-suspension.tla.ts": {
    inventory: inventory["handoff-suspension"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/event-log.tla.ts": {
    inventory: inventory["event-log"],
    minimumStates: 1000,
    search: { model: "event-log", branch: "log" },
    singleWorker: true,
  },
  "formal/searches/event-log-first.tla.ts": {
    inventory: inventory["event-log"],
    minimumStates: 1000,
    search: { model: "event-log", branch: "first" },
    singleWorker: true,
  },
  "formal/searches/event-log-later.tla.ts": {
    inventory: inventory["event-log"],
    minimumStates: 400,
    search: { model: "event-log", branch: "later" },
    singleWorker: true,
  },
  "formal/searches/event-log-first-replay.tla.ts": {
    inventory: inventory["event-log"],
    minimumStates: 1000,
    search: { model: "event-log", branch: "first-replay" },
    singleWorker: true,
    isolated: true,
  },
  "formal/searches/event-log-later-replay.tla.ts": {
    inventory: inventory["event-log"],
    minimumStates: 1000,
    search: { model: "event-log", branch: "later-replay" },
    singleWorker: true,
    isolated: true,
  },
  "formal/graph.tla.ts": {
    inventory: inventory.graph,
    minimumStates: 900,
    singleWorker: true,
  },
  "formal/github-links.tla.ts": {
    inventory: inventory["github-links"],
    minimumStates: 50,
    singleWorker: true,
  },
  "formal/github-status.tla.ts": {
    inventory: inventory["github-status"],
    minimumStates: 4500,
    singleWorker: true,
  },
  "formal/headers.tla.ts": {
    inventory: inventory.headers,
    minimumStates: 1500,
    singleWorker: true,
  },
  "formal/in-flight.tla.ts": {
    inventory: inventory["in-flight"],
    minimumStates: 170,
    singleWorker: true,
  },
  "formal/chat-claims.tla.ts": {
    inventory: inventory["chat-claims"],
    minimumStates: 150,
    singleWorker: true,
  },
  "formal/filter-focus.tla.ts": {
    inventory: inventory["filter-focus"],
    minimumStates: 4,
    singleWorker: true,
  },
  "formal/audit-access.tla.ts": {
    inventory: inventory["audit-access"],
    minimumStates: 7,
    singleWorker: true,
  },
  "formal/audit-denial.tla.ts": {
    inventory: inventory["audit-denial"],
    minimumStates: 7,
    singleWorker: true,
  },
  "formal/lead-focus.tla.ts": {
    inventory: inventory["lead-focus"],
    minimumStates: 6,
    singleWorker: true,
  },
  "formal/latest-update-focus.tla.ts": {
    inventory: inventory["latest-update-focus"],
    minimumStates: 28,
    singleWorker: true,
  },
  "formal/inbox-action-focus.tla.ts": {
    inventory: inventory["inbox-action-focus"],
    minimumStates: 8,
    singleWorker: true,
  },
  "formal/team-picker-focus.tla.ts": {
    inventory: inventory["team-picker-focus"],
    minimumStates: 30,
    singleWorker: true,
  },
  "formal/inbox-pager-focus.tla.ts": {
    inventory: inventory["inbox-pager-focus"],
    minimumStates: 51,
    singleWorker: true,
  },
  "formal/undo-after-archive-focus.tla.ts": {
    inventory: inventory["undo-after-archive-focus"],
    minimumStates: 5,
    singleWorker: true,
  },
  "formal/inbox-return-focus.tla.ts": {
    inventory: inventory["inbox-return-focus"],
    minimumStates: 52,
    singleWorker: true,
  },
  "formal/inbox-return-scroll.tla.ts": {
    inventory: inventory["inbox-return-scroll"],
    minimumStates: 6,
    singleWorker: true,
  },
  "formal/peek-departure.tla.ts": {
    inventory: inventory["peek-departure"],
    minimumStates: 6,
    singleWorker: true,
  },
  "formal/comment-visit.tla.ts": {
    inventory: inventory["comment-visit"],
    minimumStates: 7,
    singleWorker: true,
  },
  "formal/comment-send.tla.ts": {
    inventory: inventory["comment-send"],
    minimumStates: 6,
    singleWorker: true,
  },
  "formal/view-filter-save.tla.ts": {
    inventory: inventory["view-filter-save"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/view-save-entry.tla.ts": {
    inventory: inventory["view-save-entry"],
    minimumStates: 119,
    singleWorker: true,
  },
  "formal/workspace-view-migration.tla.ts": {
    inventory: inventory["workspace-view-migration"],
    minimumStates: 6,
    singleWorker: true,
  },
  "formal/command-highlight.tla.ts": {
    inventory: inventory["command-highlight"],
    minimumStates: 12,
    singleWorker: true,
  },
  "formal/compose-holder.tla.ts": {
    inventory: inventory["compose-holder"],
    minimumStates: 12,
    singleWorker: true,
  },
  "formal/view-display.tla.ts": {
    inventory: inventory["view-display"],
    minimumStates: 6,
    singleWorker: true,
  },
  "formal/open-task-read.tla.ts": {
    inventory: inventory["open-task-read"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/inbox-pending-read.tla.ts": {
    inventory: inventory["inbox-pending-read"],
    minimumStates: 4,
    singleWorker: true,
  },
  "formal/inbox-task-write-order.tla.ts": {
    inventory: inventory["inbox-task-write-order"],
    minimumStates: 8,
    singleWorker: true,
  },
  "formal/inbox-write-burst.tla.ts": {
    inventory: inventory["inbox-write-burst"],
    minimumStates: 40,
    singleWorker: true,
  },
  "formal/notification-poll.tla.ts": {
    inventory: inventory["notification-poll"],
    minimumStates: 12,
    singleWorker: true,
  },
  "formal/inbox-archive-read.tla.ts": {
    inventory: inventory["inbox-archive-read"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/inbox-restore.tla.ts": {
    inventory: inventory["inbox-restore"],
    minimumStates: 330,
    singleWorker: true,
  },
  "formal/mention-answers.tla.ts": {
    inventory: inventory["mention-answers"],
    minimumStates: 4100,
    singleWorker: true,
  },
  "formal/inbox.tla.ts": {
    inventory: inventory.inbox,
    minimumStates: 2000,
    search: { model: "inbox", branch: "alpha-alpha" },
    singleWorker: true,
  },
  "formal/searches/inbox-alpha-beta.tla.ts": {
    inventory: inventory.inbox,
    minimumStates: 2000,
    search: { model: "inbox", branch: "alpha-beta" },
    singleWorker: true,
  },
  "formal/searches/inbox-beta-alpha.tla.ts": {
    inventory: inventory.inbox,
    minimumStates: 2000,
    search: { model: "inbox", branch: "beta-alpha" },
    singleWorker: true,
  },
  "formal/searches/inbox-beta-beta.tla.ts": {
    inventory: inventory.inbox,
    minimumStates: 2000,
    search: { model: "inbox", branch: "beta-beta" },
    singleWorker: true,
  },
  "formal/oauth-grant.tla.ts": {
    inventory: inventory["oauth-grant"],
    minimumStates: 450,
    singleWorker: true,
  },
  "formal/manual-order-pointer.tla.ts": {
    inventory: inventory["manual-order-pointer"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/manual-order.tla.ts": {
    inventory: inventory["manual-order"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/repeated-writes.tla.ts": {
    inventory: inventory["repeated-writes"],
    minimumStates: 2000,
    singleWorker: true,
  },
  "formal/picker-writes.tla.ts": {
    inventory: inventory["picker-writes"],
    minimumStates: 20,
    singleWorker: true,
  },
  "formal/comment-edits.tla.ts": {
    inventory: inventory["comment-edits"],
    minimumStates: 700,
    singleWorker: true,
  },
  "formal/agent-page-reads.tla.ts": {
    inventory: inventory["agent-page-reads"],
    minimumStates: 15,
    singleWorker: true,
  },
  "formal/agent-task-cursor.tla.ts": {
    inventory: inventory["agent-task-cursor"],
    minimumStates: 4,
    singleWorker: true,
  },
  "formal/saved-answers.tla.ts": {
    inventory: inventory["saved-answers"],
    minimumStates: 3000,
    singleWorker: true,
  },
  "formal/team-saved-answers.tla.ts": {
    inventory: inventory["team-saved-answers"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/workspace-view-paging.tla.ts": {
    inventory: inventory["workspace-view-paging"],
    minimumStates: 8,
    singleWorker: true,
  },
  "formal/workspace-view-reads.tla.ts": {
    inventory: inventory["workspace-view-reads"],
    minimumStates: 5,
    singleWorker: true,
  },
  "formal/team-list-answers.tla.ts": {
    inventory: inventory["team-list-answers"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/sub-task-queue.tla.ts": {
    inventory: inventory["sub-task-queue"],
    minimumStates: 400,
    singleWorker: true,
  },
  "formal/unsent-text.tla.ts": {
    inventory: inventory["unsent-text"],
    minimumStates: 6000,
    singleWorker: true,
  },
  "formal/text-delivery-result.tla.ts": {
    inventory: inventory["text-delivery-result"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/project-text.tla.ts": {
    inventory: inventory["project-text"],
    minimumStates: 20,
    singleWorker: true,
  },
  "formal/project-drafts.tla.ts": {
    inventory: inventory["project-drafts"],
    minimumStates: 20,
    singleWorker: true,
  },
  "formal/task-updates.tla.ts": {
    inventory: inventory["task-updates"],
    minimumStates: 100,
    singleWorker: true,
  },
  "formal/initiative-creation.tla.ts": {
    inventory: inventory["initiative-creation"],
    minimumStates: 10,
    singleWorker: true,
  },
  "formal/initiative-links.tla.ts": {
    inventory: inventory["initiative-links"],
    minimumStates: 20,
    singleWorker: true,
  },
  "formal/committed-placement.tla.ts": {
    inventory: inventory["committed-placement"],
    minimumStates: 500,
    singleWorker: true,
  },
  "formal/task-moves.tla.ts": {
    inventory: inventory["task-moves"],
    minimumStates: 20,
    singleWorker: true,
  },
  "formal/templates.tla.ts": {
    inventory: inventory.templates,
    minimumStates: 5,
  },
  "formal/label-row-order.tla.ts": {
    inventory: inventory["label-row-order"],
    minimumStates: 8,
  },
  "formal/label-writes.tla.ts": {
    inventory: inventory["label-writes"],
    minimumStates: 10,
  },
  "formal/label-undo.tla.ts": {
    inventory: inventory["label-undo"],
    minimumStates: 15,
  },
  "formal/archive-undo.tla.ts": {
    inventory: inventory["archive-undo"],
    minimumStates: 15,
  },
  "formal/workspace-views.tla.ts": {
    inventory: inventory["workspace-views"],
    minimumStates: 10,
  },
  "formal/favorite-moves.tla.ts": {
    inventory: inventory["favorite-moves"],
    minimumStates: 100,
  },
  "formal/thread-resolution.tla.ts": {
    inventory: inventory["thread-resolution"],
    minimumStates: 40,
  },
  "formal/delegate-many.tla.ts": {
    inventory: inventory["delegate-many"],
    minimumStates: 25,
  },
  "formal/visibility.tla.ts": {
    inventory: inventory.visibility,
    minimumStates: 900,
    singleWorker: true,
  },
  "formal/team-purge.tla.ts": {
    inventory: inventory["team-purge"],
    minimumStates: 20,
    singleWorker: true,
  },
  "formal/team-purge-lock-order.tla.ts": {
    inventory: inventory["team-purge-lock-order"],
    minimumStates: 57,
  },
  "formal/team-deletion.tla.ts": {
    inventory: inventory["team-deletion"],
    minimumStates: 20,
    singleWorker: true,
  },
  "formal/team-confirmation.tla.ts": {
    inventory: inventory["team-confirmation"],
    minimumStates: 6,
    singleWorker: true,
  },
  "formal/team-deletion-preview.tla.ts": {
    inventory: inventory["team-deletion-preview"],
    minimumStates: 8,
    singleWorker: true,
  },
  "formal/project-updates.tla.ts": {
    inventory: inventory["project-updates"],
    minimumStates: 8,
    singleWorker: true,
  },
  "formal/joinable-team-description.tla.ts": {
    inventory: inventory["joinable-team-description"],
    minimumStates: 8,
    singleWorker: true,
  },
  "formal/team-writes.tla.ts": {
    inventory: inventory["team-writes"],
    minimumStates: 150,
    singleWorker: true,
  },
  "formal/team-changes.tla.ts": {
    inventory: inventory["team-changes"],
    minimumStates: 40,
    singleWorker: true,
  },
  "formal/team-event-read.tla.ts": {
    inventory: inventory["team-event-read"],
    minimumStates: 30,
    singleWorker: true,
  },
  "formal/subscribers.tla.ts": {
    inventory: inventory.subscribers,
    minimumStates: 90,
    singleWorker: true,
  },
  "formal/content-read.tla.ts": {
    inventory: inventory["content-read"],
    minimumStates: 20,
    singleWorker: true,
  },

  "formal/mutants/handoff-keep-delegate.tla.ts": mutant(
    "handoff",
    "delegateDiffersFromAssignee",
    'requestPatch("first","delegate-with-note") requestPatch("second","assign-bob") lockPatchMembers("first") lockTaskForPatch("first") commitPatch("first") commitPatch("second")',
    describes(
      "the nonempty delegate equals the assignee",
      (last) =>
        Number(field(last, "delegate")) > 0 &&
        field(last, "delegate") === field(last, "assignee"),
    ),
  ),
  "formal/mutants/handoff-wrong-holder.tla.ts": mutant(
    "handoff",
    "holderMatchesAssignment",
    patch("delegate-with-note"),
    describes(
      "the holder equals the assignee while a different delegate is set",
      (last) =>
        Number(field(last, "delegate")) > 0 &&
        field(last, "holder") === field(last, "assignee") &&
        field(last, "holder") !== field(last, "delegate"),
    ),
  ),
  "formal/mutants/handoff-skip-departure.tla.ts": mutant(
    "handoff",
    "departedDelegateCleared",
    'requestPatch(*,"delegate-with-note") commitPatch(*) beginDeparture("left") commitDeparture',
    valueIs("delegate", 2),
  ),
  "formal/mutants/handoff-close-without-lock.tla.ts": mutant(
    "handoff",
    "departedDelegateCleared",
    'lockPatchMembers(*) beginDeparture("closed") commitPatch(*)',
    valueIs("membership", "closed"),
    valueIs("delegate", 2),
  ),
  "formal/mutants/handoff-drop-note.tla.ts": mutant(
    "handoff",
    "handoffNoteRequiresChange",
    patch("delegate-with-note"),
    valueIs("noteMismatch", true),
  ),
  "formal/mutants/handoff-wrong-assignment.tla.ts": mutant(
    "handoff",
    "patchResultMatchesRequest",
    patch("assign-ada"),
    valueIs("assignee", 0),
    valueIs("patchMismatch", true),
  ),
  "formal/mutants/handoff-drop-embedded-handoff.tla.ts": mutant(
    "handoff",
    "assignmentEventsMatchChanges",
    patch("delegate-with-note"),
    distinctPayloads,
  ),
  "formal/mutants/handoff-wrong-deactivation-message.tla.ts": mutant(
    "handoff",
    "assignmentEventsMatchChanges",
    'commitPatch(*) beginDeparture("deactivated") commitDeparture',
    valueIs("membership", "deactivated"),
    distinctPayloads,
  ),
  "formal/mutants/handoff-suspension-read-before-lock.tla.ts": mutant(
    "handoff-suspension",
    "returnUsesCommittedSuspension",
    "requestReturn commitSuspension holdReturn commitReturn",
    valueIs("firstCommit", "suspension"),
    valueIs("assigneePresent", true),
  ),

  "formal/mutants/event-log-no-head-lock.tla.ts": mutant(
    "event-log",
    "gaplessCommitOrder",
    "allocateSeq(0) allocateSeq(1) insertEvents(1) commitWrite(1)",
    describes(
      "the first committed sequence is above 1",
      (last) => Number(at(field(last, "committed"), 0)) > 1,
    ),
  ),
  "formal/mutants/event-log-poll-full-page-head.tla.ts": mutant(
    "event-log",
    "pollingReadsEachEligibleEventOnce",
    "commitWrite(*) beginPoll(1) finishPoll",
    valueIs("lastPoll", [1], "page"),
    valueIs("expectedAfter", 1),
    valueIs("after", 2),
  ),
  "formal/mutants/event-log-poll-short-page-last-row.tla.ts": mutant(
    "event-log",
    "pollingReadsEachEligibleEventOnce",
    "commitWrite(*) beginPoll(2) finishPoll",
    valueIs("lastPoll", [1], "page"),
    valueIs("expectedAfter", 2),
    valueIs("after", 1),
  ),
  "formal/mutants/event-log-poll-empty-page-stays-put.tla.ts": mutant(
    "event-log",
    "pollingReadsEachEligibleEventOnce",
    "commitWrite(*) beginPoll(1) finishPoll beginPoll(*) finishPoll",
    valueIs("lastPoll", [], "page"),
    valueIs("expectedAfter", 2),
    valueIs("after", 1),
  ),
  "formal/mutants/event-log-poll-empty-page-uses-head.tla.ts": mutant(
    "event-log",
    "pollingReadsEachEligibleEventOnce",
    "commitWrite(*) finishPoll skipPastHead beginPoll(*) finishPoll",
    valueIs("lastPoll", [], "page"),
    describes(
      "the cursor moved back from one past the head to the head",
      (last) =>
        numberAt(field(last, "lastPoll"), "after") ===
          numberAt(field(last, "expectedAfter")) &&
        numberAt(field(last, "after")) ===
          numberAt(field(last, "expectedAfter")) - 1,
    ),
  ),
  "formal/mutants/event-log-fanout-unmatched-tail.tla.ts": mutant(
    "event-log",
    "fanOutCursorsMatchBatch",
    "startDeliverySearch(1) beginFanOut commitFanOut",
    valueIs("expectedFanoutSeq", 2),
    valueIs("expectedLastMatchedSeq", 1),
    valueIs("fanoutSeq", 1),
  ),
  "formal/mutants/event-log-drop-delivery.tla.ts": mutant(
    "event-log",
    "noCommittedEventLost",
    "startDeliverySearch(1) beginFanOut commitFanOut",
    valueIs("deliveries", []),
    valueIs("lastMatchedSeq", 1),
  ),
  "formal/mutants/event-log-scan-predecessor.tla.ts": mutant(
    "event-log",
    "predecessorsMatchCommittedEvents",
    "startDeliverySearch(1) beginFanOut commitFanOut beginFanOut commitFanOut",
    valueIs("deliveries", 3, -1, "seq"),
    valueIs("deliveries", "2", -1, "prevSeq"),
  ),
  "formal/mutants/event-log-stale-record.tla.ts": recordingMutant(
    "staleOutcomePreservesCurrentClaim",
    `${firstClaim} renewDelivery(0,false) expireClaim(0) claimDelivery(1) beginRenewal(1) renewDelivery(1,false) checkBeforeSetup(0) checkBeforeSetup(1) checkSendBudget(1,false) sendDelivery(1) handleSendRefusal(0) recordDelivery(0)`,
    staleInterleaving,
    `${postConnectRefusal} ${nextSend} recordDelivery(0)`,
    [
      valueIs("staleRecord", 0, "worker"),
      valueIs("staleRecord", 1, "owner"),
      changedClaim,
    ],
  ),
  "formal/mutants/event-log-record-expired.tla.ts": recordingMutant(
    "staleOutcomePreservesCurrentClaim",
    `${expiredBeforeSetupCheck} recordDelivery(0)`,
    `${initialSend} receiveResponse(0,"accepted") expireClaim(0) recordDelivery(0)`,
    `${postConnectRefusal} recordDelivery(0)`,
    [
      valueIs("staleRecord", 0, "worker"),
      valueIs("staleRecord", null, "owner"),
      valueIs("claims", null, 1),
      valueIs("expired", true, 0),
      changedClaim,
    ],
  ),
  "formal/mutants/event-log-send-after-claim-loss.tla.ts": mutant(
    "event-log",
    "failedRenewalPreventsSend",
    `${expiryDuringRenewal} sendDelivery(0)`,
    valueIs("renewed", false, 0),
    lastWire("worker", 0),
    lastWire("expiredAtSend", true),
  ),
  "formal/mutants/event-log-no-receipt.tla.ts": mutant(
    "event-log",
    "acknowledgedDeliveryIsRecorded",
    `${initialSend} receiveResponse(0,"accepted") recordDelivery(0)`,
    describes(
      "an acknowledged row is still pending at attempt 0",
      (last) =>
        at(rowOf(last), "state") === "pending" &&
        at(rowOf(last), "attempt") === 0,
    ),
  ),
  "formal/mutants/event-log-drop-observation.tla.ts": mutant(
    "event-log",
    "acknowledgedDeliveryIsRecorded",
    `${initialSend} receiveResponse(0,*)`,
    lastWire("worker", 0),
    valueIs("received", [null, null]),
    describes(
      "the response can only come from an observing receiver",
      (last) => {
        const outcome = at(field(last, "claims"), 0, "outcome");
        return outcome === "accepted" || outcome === "unacknowledged";
      },
    ),
  ),
  "formal/mutants/event-log-no-predecessor-header.tla.ts": mutant(
    "event-log",
    "predecessorsMatchCommittedEvents",
    `startDeliverySearch(3) beginFanOut commitFanOut beginFanOut commitFanOut claimDelivery(0) beginRenewal(0) renewDelivery(0,false) checkBeforeSetup(0) ${firstWrite}`,
    valueIs("claims", "1", 0, "prevSeq"),
    lastWire("prevSeq", null),
  ),
  "formal/mutants/event-log-replay-zero-predecessor.tla.ts": mutant(
    "event-log",
    "predecessorsMatchCommittedEvents",
    `startDeliverySearch(*) replayDelivery claimDelivery(0) beginRenewal(0) renewDelivery(0,false) checkBeforeSetup(0) ${firstWrite}`,
    valueIs("claims", null, 0, "prevSeq"),
    lastWire("prevSeq", "0"),
  ),
  "formal/mutants/event-log-replay-keeps-lease.tla.ts": mutant(
    "event-log",
    "failedRenewalPreventsSend",
    `commitFanOut claimDelivery(0) replayDelivery beginRenewal(0) renewDelivery(0,false) checkBeforeSetup(0) ${firstWrite}`,
    valueIs("replay", "reset"),
    valueIs("expired", false, 0),
    valueIs("renewed", false, 0),
    lastWire("worker", 0),
  ),
  "formal/mutants/event-log-failed-stays-claimed.tla.ts": recordingMutant(
    "failedDeliveryReturnsToRetry",
    `${preSetupRefusal} recordDelivery(0)`,
    `${initialSend} receiveResponse(0,"failed") recordDelivery(0)`,
    `${postConnectRefusal} recordDelivery(0)`,
    [
      missingRetry,
      describes(
        "the durable attempt was incremented",
        (last) => at(rowOf(last), "attempt") === 1,
      ),
    ],
  ),
  "formal/mutants/event-log-ignore-failure.tla.ts": recordingMutant(
    "failedDeliveryReturnsToRetry",
    `${preSetupRefusal} recordDelivery(0)`,
    `${initialSend} receiveResponse(0,"failed") recordDelivery(0)`,
    `${postConnectRefusal} recordDelivery(0)`,
    [
      missingRetry,
      describes(
        "the durable attempt stayed at zero",
        (last) => at(rowOf(last), "attempt") === 0,
      ),
    ],
  ),
  "formal/mutants/event-log-retry-changes-id.tla.ts": recordingMutant(
    "retryKeepsEventIdentity",
    `${preSetupRefusal} recordDelivery(0) makeRetryDue ${nextSend}`,
    `${initialSend} receiveResponse(0,*) recordDelivery(0) makeRetryDue ${nextSend}`,
    `${postConnectRefusal} recordDelivery(0) makeRetryDue ${nextSend}`,
    [
      lastWire("attempt", 2),
      describes("worker 1 retries a different committed event", (last) => {
        const wire = at(field(last, "sent"), -1);
        const seq = field(last, "deliverySearch");
        const rows = tuple(field(last, "eventRows"));
        return (
          at(wire, "worker") === 1 &&
          numberAt(wire, "seq") !== seq &&
          rows.some(
            (row) =>
              at(row, "seq") === numberAt(wire, "seq") &&
              stringAt(row, "id") === stringAt(wire, "id"),
          ) &&
          rows.some(
            (row) =>
              at(row, "seq") === seq &&
              stringAt(row, "id") !== stringAt(wire, "id"),
          )
        );
      }),
    ],
    describes(
      "the retry uses a different committed row's sequence and identity",
      (last) => {
        const first = at(field(last, "sent"), 0);
        const second = at(field(last, "sent"), 1);
        return (
          numberAt(first, "seq") !== numberAt(second, "seq") &&
          stringAt(first, "id") !== stringAt(second, "id") &&
          tuple(field(last, "eventRows")).some(
            (row) =>
              at(row, "seq") === numberAt(second, "seq") &&
              stringAt(row, "id") === stringAt(second, "id"),
          )
        );
      },
    ),
  ),
  "formal/mutants/event-log-send-twice.tla.ts": mutant(
    "event-log",
    "distinctAttemptsRequireRetryOrReplay",
    `${initialSend} sendDelivery(0)`,
    valueIs("sent", 0, 0, "worker"),
    lastWire("worker", 0),
    lastWire("attempt", 1),
  ),
  "formal/mutants/event-log-skip-send-budget-check.tla.ts": mutant(
    "event-log",
    "deliveredOnlyWithRetry",
    `${initialSetup} expireClaim(0) ${nextSetup} sendDelivery(1) sendDelivery(0)`,
    ...expiredWorkerSendsSecond,
  ),
  "formal/mutants/event-log-start-budget-after-renewal.tla.ts": mutant(
    "event-log",
    "sendApprovalPreservesLeaseReserve",
    `${firstClaim} renewDelivery(0,true) checkBeforeSetup(0) checkSendBudget(0,true)`,
    valueIs("claims", "budget-approved", 0, "phase"),
    valueIs("liveOwner", 0),
    valueIs("sent", []),
    describes(
      "a live claim is approved inside the lease reserve after the deadline shifted past the start of renewal",
      (last, _before, steps) => {
        const start = steps.find(({ name }) => name === "beginRenewal");
        const claims = field(last, "claims");
        return (
          Number(at(field(start, "claims"), 0, "sendDeadline")) <
            Number(field(last, "now")) &&
          Number(at(claims, 0, "sendDeadline")) > Number(field(last, "now")) &&
          Number(at(claims, 0, "token")) - Number(field(last, "now")) === 1
        );
      },
    ),
  ),

  "formal/mutants/graph-no-advisory-lock.tla.ts": mutant(
    "graph",
    "blockingGraphAcyclic",
    'chooseGraph("blocking",false) requestLink("first","beta","alpha") requestLink("second","alpha","beta") checkLink("first") checkLink("second") commitLink("first") commitLink("second")',
    describes("both reciprocal blocking edges were published", (last) =>
      reciprocal(last, "blocking"),
    ),
  ),
  "formal/mutants/graph-no-parent-lock.tla.ts": mutant(
    "graph",
    "parentGraphAcyclic",
    'chooseGraph("parent",false) requestLink("first",*,*) requestLink("second",*,*) checkLink("first") checkLink("second") commitLink(*) commitLink(*)',
    describes("both reciprocal parent edges were published", (last) =>
      reciprocal(last, "parents"),
    ),
  ),
  "formal/mutants/graph-immediate-parent-only.tla.ts": mutant(
    "graph",
    "linkRefusalsMatchGraph",
    'chooseGraph("parent",true) requestLink("first","gamma","alpha") requestLink("second","beta","gamma") checkLink("first") commitLink("first") checkLink("second")',
    valueIs("refusalMismatch", true),
    describes(
      "two parent edges are already present",
      (last) => edgeCount(last, "parents") === 2,
    ),
  ),
  "formal/mutants/graph-wrong-parent.tla.ts": mutant(
    "graph",
    "linkWritesMatchRequest",
    'chooseGraph("parent",false) requestLink("first","beta","alpha") checkLink("first") commitLink("first")',
    valueIs("resultMismatch", true),
    valueIs("parents", [], "beta"),
  ),
  "formal/mutants/graph-wrong-created.tla.ts": mutant(
    "graph",
    "linkWritesMatchRequest",
    'chooseGraph("blocking",*) requestLink("first",*,*) checkLink("first") commitLink("first")',
    valueIs("resultMismatch", true),
    describes(
      "the blocking edge set is unchanged on commit",
      (last, before) =>
        JSON.stringify(field(last, "blocking")) ===
        JSON.stringify(field(before, "blocking")),
    ),
  ),
  "formal/mutants/graph-omit-task-from-order.tla.ts": mutant(
    "graph",
    "topologicalOrderCoversTasks",
    'chooseGraph("blocking",true) requestLink("first",*,*) checkLink("first") commitLink("first")',
    describes(
      "committing the second blocking edge triggers the incomplete order",
      (last) => edgeCount(last, "blocking") === 2,
    ),
  ),
  "formal/mutants/graph-publish-rolled-back-parent.tla.ts": mutant(
    "graph",
    "linkWritesMatchRequest",
    mixedPatch,
    valueIs("resultMismatch", true),
    describes(
      "the parent map changed despite rollback",
      (last, before) =>
        JSON.stringify(field(last, "parents")) !==
        JSON.stringify(field(before, "parents")),
    ),
  ),

  "formal/mutants/headers-compare-url-at-request.tla.ts": mutant(
    "headers",
    "headersMatchRequestUrl",
    "commitUpdate(*) commitUpdate(*) readSubscription sendRequest",
    valueIs("sent", "old", 0, "url"),
    valueIs("sent", "new", 0, "headersFor"),
  ),
  "formal/mutants/headers-compare-url-alone.tla.ts": mutant(
    "headers",
    "onlyCurrentReceiverDisables",
    "readSubscription commitUpdate(*) commitUpdate(*) recordFailure(true)",
    valueIs("disabled", "old", "failed", "headersFor"),
    valueIs("disabled", null, "current", "headersFor"),
  ),
  "formal/mutants/github-links-no-removal-check.tla.ts": mutant(
    "github-links",
    "removedLinkStaysAway",
    "beginRead addLink removeLink commitLink",
    valueIs("removedByPerson", true),
    valueIs("link", "reader", "by"),
  ),
  "formal/mutants/github-links-check-before-lock.tla.ts": mutant(
    "github-links",
    "removedLinkStaysAway",
    "beginRead addLink removeLink commitLink",
    valueIs("removedByPerson", true),
    valueIs("link", "reader", "by"),
  ),
  "formal/mutants/github-links-forget-repository.tla.ts": mutant(
    "github-links",
    "removedLinkStaysAway",
    'beginRead addLink removeLink changeList("second") commitLink',
    valueIs("removal", null, "repository"),
    valueIs("link", "new", "name"),
  ),
  "formal/mutants/github-status-read-before-lock.tla.ts": mutant(
    "github-status",
    "stageFollowsEveryLink",
    'beginRead("first") beginRead("second") storeRead("first") storeRead("second")',
    valueIs("stage", null),
    valueIs("stored", "open", "first"),
    valueIs("stored", "open", "second"),
  ),
  "formal/mutants/github-status-only-this-one.tla.ts": mutant(
    "github-status",
    "taskWaitsForEveryMerge",
    'changeOnGitHub("first","merged") beginRead("first") storeRead("first")',
    valueIs("status", "done"),
    valueIs("stored", "unread", "second"),
  ),
  "formal/mutants/github-status-record-held-merge.tla.ts": mutant(
    "github-status",
    "currentRuleApplies",
    'changeOnGitHub("second","elsewhere") storeRead("second") removeSecondLink storeRead("first")',
    valueIs("stage", "merged"),
    valueIs("status", "todo"),
  ),
  "formal/mutants/github-status-every-read.tla.ts": mutant(
    "github-status",
    "handStatusStays",
    'beginRead("first") beginRead("second") storeRead("first") storeRead("second") setStatusByHand loseSecondRepository',
    valueIs("handStatusUndone", true),
  ),
  "formal/mutants/in-flight-claim-busy-receiver.tla.ts": mutant(
    "in-flight",
    "laterBatchWaitsForEarlier",
    "beginPass claimDue finishSend(*) beginPass claimDue",
    valueIs("batchesOverlapped", true),
  ),
  "formal/mutants/in-flight-ignore-places-taken.tla.ts": mutant(
    "in-flight",
    "placesStayBounded",
    'beginPass claimDue finishSend("quiet") beginPass claimDue',
    valueIs("sending", 2, "slow"),
    valueIs("sending", 2, "quiet"),
  ),
  "formal/mutants/chat-claims-no-lock.tla.ts": mutant(
    "chat-claims",
    "oneMessageAtATime",
    'fanOutNotice beginClaim(*,"notice") queuePing beginClaim(*,"ping") commitClaim(*) commitClaim(*)',
    valueIs("overlapped", true),
  ),
  "formal/mutants/filter-focus-delayed.tla.ts": mutant(
    "filter-focus",
    "closedMenuReturnsFocus",
    "removeRow pressEscape settleList closeMenu",
    valueIs("focus", "another row"),
  ),
  "formal/mutants/audit-access-shared-denial.tla.ts": mutant(
    "audit-access",
    "returnRevalidatesAccess",
    "checkWhileDenied restoreAccess returnToPage finishRead",
    valueIs("pending", "none"),
    valueIs("showingLog", false),
  ),
  "formal/mutants/audit-denial-replayed.tla.ts": mutant(
    "audit-denial",
    "newerFilterReadCanFinish",
    "receiveDenial requestAnotherFilter finishEarlierCheck",
    valueIs("filterRead", "canceled"),
  ),
  "formal/mutants/latest-update-focus-stale.tla.ts": mutant(
    "latest-update-focus",
    "latestUpdateFocus",
    "removeLastUpdate finishRemoval postAgain",
    valueIs("atRemoval", "preview"),
    valueIs("afterRemoval", "body"),
    valueIs("open", true),
    valueIs("focus", "preview"),
  ),
  "formal/mutants/lead-focus-late-arrival.tla.ts": mutant(
    "lead-focus",
    "currentLeadFocus",
    "openMenu arrivePeople",
    valueIs("focus", "menu"),
  ),
  "formal/mutants/lead-focus-moved-arrival.tla.ts": mutant(
    "lead-focus",
    "currentLeadFocus",
    "openMenu pressArrow arrivePeople",
    valueIs("focus", "lead"),
  ),
  "formal/mutants/inbox-action-focus-overwrites-title.tla.ts": mutant(
    "inbox-action-focus",
    "focusFollowsTheLatestAction",
    "focusTitle",
    valueIs("focus", "target"),
  ),
  "formal/mutants/team-picker-focus-early-clear.tla.ts": mutant(
    "team-picker-focus",
    "teamPickerFocus",
    'refresh("menu") pressEscape receiveDirectory receiveDetail',
    describes("Escape cleared the marker", (_last, _before, steps) => {
      const armed = field(steps[1], "marker") === true;
      const cleared = field(steps[2], "marker") === false;
      return steps.length === 5 && armed && cleared;
    }),
    valueIs("owner", "picker"),
    valueIs("directoryReady", true),
    valueIs("detail", "added"),
    valueIs("focus", "body"),
    valueIs("moves", 0),
  ),
  "formal/mutants/inbox-pager-focus-native-disabled.tla.ts": mutant(
    "inbox-pager-focus",
    "pagerRespectsFocusAndDestination",
    'archiveNeighbor("next") receiveList',
    describes("Next had focus before the refresh", (_, before) => {
      return field(before, "focus") === "next" && !field(before, "received");
    }),
    valueIs("visible", ["first", "middle"]),
    valueIs("route", "middle"),
    valueIs("attempt", "none"),
    valueIs("focus", "body"),
  ),
  "formal/mutants/undo-after-archive-focus-late-archive.tla.ts": mutant(
    "undo-after-archive-focus",
    "undoRestoresFocus",
    "startUndo finishArchive finishUndo",
    valueIs("focus", "listTab"),
  ),
  "formal/mutants/inbox-return-focus-stale.tla.ts": mutant(
    "inbox-return-focus",
    "keepsNeighborFocused",
    "openLast(true) confirmArchive goBack finishRead",
    describes("Back focused the archived row", (_, before) => {
      const opened = field(before, "opened");
      return (
        field(before, "focus") === opened &&
        tuple(field(before, "cached")).includes(opened) &&
        !tuple(field(before, "server")).includes(opened)
      );
    }),
    valueIs("focus", null),
    valueIs("pending", false),
  ),
  "formal/mutants/inbox-return-scroll-missing-event.tla.ts": mutant(
    "inbox-return-scroll",
    "restoresInboxPosition",
    "scrollInbox openTask returnToInbox",
    valueIs("position", 0),
  ),
  "formal/mutants/peek-departure-shared-read.tla.ts": mutant(
    "peek-departure",
    "departureUsesItsOwnAnswer",
    "removeRow answerOpeningRead",
    valueIs("shown", "opening"),
  ),
  "formal/mutants/comment-visit-stale-answer.tla.ts": mutant(
    "comment-visit",
    "onlyCurrentVisitFocuses",
    "chooseResult chooseResult receiveLiveComment",
    valueIs("focused", true),
  ),
  "formal/mutants/comment-send-waits-for-timeline.tla.ts": mutant(
    "comment-send",
    "secondCommentCanSend",
    "sendFirst confirmFirst sendSecond",
    valueIs("second", "draft"),
  ),
  "formal/mutants/view-filter-save-keeps-old-version.tla.ts": mutant(
    "view-filter-save",
    "filterSaveAccountsForOwnPublish",
    "publishDisplay saveFilter receiveDisplay writeFilter",
    valueIs("result", "conflict"),
  ),
  "formal/mutants/view-save-entry-captured-search.tla.ts": mutant(
    "view-save-entry",
    "saveClearsOnlyItsDraft",
    "chooseDisplay finishSave",
    valueIs("expected", "0 view list none"),
    valueIs("display", "board"),
  ),
  "formal/mutants/workspace-view-migration-no-pause.tla.ts": mutant(
    "workspace-view-migration",
    "readFinishesBeforeReaderRelease",
    "requestExclusiveLock timeoutLockAttempt startReadAfterTimeout",
    valueIs("readFinished", false),
  ),
  "formal/mutants/command-highlight-select-on-answer.tla.ts": mutant(
    "command-highlight",
    "lostHighlightStaysCleared",
    "loseTeam receiveTasks",
    valueIs("chosen", "default"),
  ),
  "formal/mutants/compose-holder-overwrite-choice.tla.ts": mutant(
    "compose-holder",
    "holderFollowsChoiceAndEligibility",
    "findHolder",
    valueIs("shown", "holder"),
  ),
  "formal/mutants/view-display-keeps-old-read.tla.ts": mutant(
    "view-display",
    "confirmedBoardStays",
    "beginRead saveBoard publishSave confirmSave finishRead",
    valueIs("shown", "list"),
  ),
  "formal/mutants/view-display-clears-before-observing.tla.ts": mutant(
    "view-display",
    "confirmedBoardStays",
    "saveBoard publishSave confirmSave",
    valueIs("shown", "list"),
  ),
  "formal/mutants/open-task-read-during-change.tla.ts": mutant(
    "open-task-read",
    "noReadDuringChange",
    "startChange send",
    valueIs("readDuringChange", true),
  ),
  "formal/mutants/open-task-read-stale-failure.tla.ts": mutant(
    "open-task-read",
    "successfulReadSentOnce",
    "arrive send show settle(false) send returnToPage settle(true) send",
    valueIs("duplicateSuccess", true),
  ),
  "formal/mutants/open-task-read-unshown.tla.ts": mutant(
    "open-task-read",
    "readOnlyShown",
    "arrive send",
    valueIs("readBeyondShown", true),
  ),
  "formal/mutants/open-task-read-overlap.tla.ts": mutant(
    "open-task-read",
    "oneReadAtATime",
    "arrive send show send",
    valueIs("pending", [0, 1]),
  ),
  "formal/mutants/inbox-pending-read-stale-list.tla.ts": mutant(
    "inbox-pending-read",
    "pendingReadStays",
    "markRead refresh",
    valueIs("shownRead", false),
  ),
  "formal/mutants/inbox-task-write-order-unserialized.tla.ts": mutant(
    "inbox-task-write-order",
    "lastChoiceWins",
    "markRead markUnread settle(1) settle(0)",
    valueIs("storedRead", true),
    valueIs("latestRead", false),
  ),
  "formal/mutants/inbox-write-burst-early-refresh.tla.ts": mutant(
    "inbox-write-burst",
    "oneRefreshPerDrain",
    "enqueue(*) enqueue(*) settle(*,*)",
    valueIs("refreshes", 1),
  ),
  "formal/mutants/inbox-write-burst-stale-answer.tla.ts": mutant(
    "inbox-write-burst",
    "visibleRowsMatchWrites",
    "startRead settle(*,true) answerRead",
    valueIs("shown", 3),
  ),
  "formal/mutants/inbox-write-burst-undo-races-archive.tla.ts": mutant(
    "inbox-write-burst",
    "undoWaitsForArchive",
    "enqueue(*) requestUndo(*)",
    valueIs("undoRaced", true),
  ),
  "formal/mutants/notification-poll-uncapped.tla.ts": mutant(
    "notification-poll",
    "settledPageHasNotifications",
    "publish look read fanOut",
    valueIs("seen", 0),
  ),
  "formal/mutants/inbox-archive-read-cached-row.tla.ts": mutant(
    "inbox-archive-read",
    "undoMatchesBulkArchive",
    "archiveElsewhere(1) beginArchiveRead archiveRead undoArchiveRead",
    valueIs("wrongUndo", true),
  ),
  "formal/mutants/inbox-archive-read-stale-eligibility.tla.ts": mutant(
    "inbox-archive-read",
    "archiveReadKeepsIneligible",
    "beginArchiveRead makeIneligible(*) archiveRead",
    valueIs("archivedIneligible", true),
  ),
  "formal/mutants/inbox-restore-earlier-archive.tla.ts": mutant(
    "inbox-restore",
    "restoreMatchesArchive",
    "arrive(*) arrive(*) viewGroup archiveViewed(*) restore(0,*)",
    valueIs("wrongRestore", true),
  ),
  "formal/mutants/mention-answers-only-with-reply.tla.ts": mutant(
    "mention-answers",
    "answeredMentionsAreRead",
    "mention(*) beginAnswer(*) commitAnswer beginFanOut commitFanOut",
    valueIs("rows", false, 0, "read"),
  ),
  "formal/mutants/mention-answers-later-mention.tla.ts": mutant(
    "mention-answers",
    "openMentionsStayUnread",
    "beginAnswer(*) commitAnswer mention(*) beginFanOut commitFanOut",
    valueIs("rows", true, 0, "read"),
  ),
  "formal/mutants/inbox-unbounded-read.tla.ts": mutant(
    "inbox",
    "newArrivalsStayUnread",
    afterView("read-all"),
    describes(
      "bulk read marks a newer row read while resolving the viewed boundary",
      (last, before) => {
        const { newer, resolved, boundary } = arrivalRows(before, last);
        return resolved === boundary && at(newer, "read") === true;
      },
    ),
  ),
  "formal/mutants/inbox-unbounded-visit.tla.ts": mutant(
    "inbox",
    "newArrivalsStayUnread",
    "visitTask(*) appendEvent(*) beginNotificationFanOut commitNotificationFanOut applyInboxChange",
    describes(
      "task visit without event bound marks an event that arrived after the page snapshot as read",
      (last, before) => {
        const { newer, resolved, boundary } = arrivalRows(before, last);
        return resolved === boundary && at(newer, "read") === true;
      },
    ),
  ),
  "formal/mutants/inbox-visit-reads-snoozed-mention.tla.ts": mutant(
    "inbox",
    "readMatchesView",
    'viewInbox("alpha","snooze",*) resolveNotificationId applyInboxChange visitTask("alpha") applyInboxChange',
    valueIs("rows", 1, 0, "deadline"),
    valueIs("rows", true, 0, "read"),
  ),
  "formal/mutants/inbox-latest-lookup.tla.ts": mutant(
    "inbox",
    "newArrivalsStayUnread",
    afterView("read"),
    describes(
      "single read resolves and reads a newer same-task row",
      (last, before) => {
        const { newer, resolved, boundary } = arrivalRows(before, last);
        return (
          resolved > boundary &&
          at(newer, "seq") === resolved &&
          at(newer, "read") === true
        );
      },
    ),
  ),
  "formal/mutants/inbox-no-op-read.tla.ts": mutant(
    "inbox",
    "readMatchesView",
    'commitNotificationFanOut viewInbox(*,"read",*) resolveNotificationId applyInboxChange',
    valueIs("rows", false, 0, "read"),
    valueIs("wrongRead", true),
  ),
  "formal/mutants/inbox-unbounded-snooze.tla.ts": mutant(
    "inbox",
    "snoozeMatchesView",
    afterView("snooze"),
    describes(
      "the newer same-task row acquired the deadline",
      (last, before) => at(arrivalRows(before, last).newer, "deadline") === 1,
    ),
  ),
  "formal/mutants/inbox-oldest-view.tla.ts": mutant(
    "inbox",
    "viewUsesNewestShown",
    'commitNotificationFanOut viewInbox("alpha","read-all",*)',
    valueIs("groups", 2, 0, "seq"),
    valueIs("request", "1", "id"),
  ),
  "formal/mutants/inbox-read-hidden.tla.ts": mutant(
    "inbox",
    "readAllLeavesSnoozedGroups",
    'viewInbox(*,"snooze",*) resolveNotificationId applyInboxChange viewInbox("alpha","read-all",*) resolveNotificationId applyInboxChange',
    describes("a row under a live snooze changed to read", (last, before) =>
      tuple(field(last, "rows")).some(
        (row, i) =>
          Number(at(row, "deadline")) > Number(field(last, "now")) &&
          at(row, "read") === true &&
          at(field(before, "rows"), i, "read") === false,
      ),
    ),
  ),
  "formal/mutants/inbox-omit-badge.tla.ts": mutant(
    "inbox",
    "unreadCountMatchesRows",
    'appendEvent("alpha") beginNotificationFanOut commitNotificationFanOut',
    valueIs("groups", true, 0, "unread"),
    valueIs("badge", null),
    valueIs("wrongBadge", true),
  ),
  "formal/mutants/inbox-oldest-group.tla.ts": mutant(
    "inbox",
    "newestNotificationPerTask",
    'appendEvent("alpha") appendEvent("alpha") beginNotificationFanOut commitNotificationFanOut',
    valueIs("groups", 1, 0, "seq"),
    valueIs("rows", 2, -1, "seq"),
  ),
  "formal/mutants/inbox-show-hidden.tla.ts": mutant(
    "inbox",
    "snoozedGroupsFollowAwakeRows",
    'commitNotificationFanOut viewInbox(*,"snooze",*) resolveNotificationId applyInboxChange',
    valueIs("groups", true, 0, "snoozed"),
    valueIs("shownIds", ["1"]),
    valueIs("wrongVisibility", true),
  ),
  "formal/mutants/inbox-hide-expired.tla.ts": mutant(
    "inbox",
    "snoozedGroupsFollowAwakeRows",
    'viewInbox(*,"snooze",*) resolveNotificationId applyInboxChange expireSnoozes',
    valueIs("now", 1),
    valueIs("rows", 1, 0, "deadline"),
    valueIs("groups", false, 0, "snoozed"),
    valueIs("shownIds", []),
    valueIs("wrongVisibility", true),
  ),
  "formal/mutants/inbox-late-undone-return.tla.ts": mutant(
    "inbox",
    "undoneGiveBackIsRead",
    "undoGiveBack commitNotificationFanOut",
    valueIs("rows", false, 1, "read"),
  ),
  "formal/mutants/manual-order-pointer-live-gap.tla.ts": mutant(
    "manual-order-pointer",
    "picturedGapStays",
    "begin markGap drop",
  ),
  "formal/mutants/manual-order-send-early.tla.ts": mutant(
    "manual-order",
    "acceptedMovesKeepTheirOrder",
    "answer(1,true) answer(0,true)",
    valueIs("server", "ADCB"),
  ),
  "formal/mutants/repeated-writes-no-comparison.tla.ts": mutant(
    "repeated-writes",
    "unseenChangeStays",
    "send readLatest repeat",
    valueIs("unseenChangeLost", true),
  ),
  "formal/mutants/picker-writes-read-before-turn.tla.ts": mutant(
    "picker-writes",
    "picksUseLatestSave",
    "finishWrite beginWrite finishWrite",
    valueIs("usedStaleVersion", true),
  ),
  "formal/mutants/initiative-creation-compare-before-lock.tla.ts": mutant(
    "initiative-creation",
    "oneCreationPerTag",
    "send(0) send(1) arrive(0) arrive(1) create(*) create(*)",
    valueIs("created", 0, 0),
    valueIs("created", 0, 1),
  ),
  "formal/mutants/initiative-links-state-only.tla.ts": mutant(
    "initiative-links",
    "noStaleChange",
    "send(0,true) send(1,true) save(*) send(*,false) save(*) save(1)",
    valueIs("savedStale", true),
  ),
  "formal/mutants/committed-placement-eager.tla.ts": mutant(
    "committed-placement",
    "lastCommittedPlacement",
    "moveTeam leaveProject commit",
    valueIs("task", null, "project"),
    valueIs("commits", "A", 0, "team"),
    valueIs("commits", "P", 0, "project"),
    valueIs("commits", "B", 1, "team"),
    valueIs("commits", null, 1, "project"),
    valueIs("saved", "B", "hiddenInitiative", "team"),
    valueIs("saved", "P", "hiddenInitiative", "project"),
    valueIs("saved", "B", "excludedMilestone", "team"),
    valueIs("saved", "P", "excludedMilestone", "project"),
  ),
  "formal/mutants/committed-placement-no-original.tla.ts": mutant(
    "committed-placement",
    "lastCommittedPlacement",
    "leaveProject commit",
    valueIs("task", null, "project"),
    valueIs("commits", "A", 0, "team"),
    valueIs("commits", "P", 0, "project"),
    valueIs("commits", null, 1, "project"),
    valueIs("saved", null, "hiddenInitiative"),
    valueIs("saved", null, "excludedMilestone"),
  ),
  "formal/mutants/task-moves-no-project-lock.tla.ts": mutant(
    "task-moves",
    "aliasesFollowCommitOrder",
    "reserve(*,*) reserve(*,*) commit(*) commit(*)",
  ),
  "formal/mutants/repeated-writes-no-version.tla.ts": mutant(
    "repeated-writes",
    "unseenChangeStays",
    "send readLatest changeByOther(*) repeat",
    valueIs("unseenChangeLost", true),
  ),
  "formal/mutants/repeated-writes-show-repeated-save.tla.ts": mutant(
    "repeated-writes",
    "unseenChangeStays",
    "repeat beginWrite send",
    valueIs("unseenChangeLost", true),
    valueIs("savedByRepeat", true),
  ),
  "formal/mutants/comment-edits-read-before-lock.tla.ts": mutant(
    "comment-edits",
    "unseenTextStays",
    "requestSave(*) requestSave(*) lockComment(*) commitSave lockComment(*) commitSave",
    valueIs("unseenTextLost", true),
    valueIs("saved", 2),
  ),
  "formal/mutants/comment-edits-same-moment.tla.ts": mutant(
    "comment-edits",
    "unseenTextStays",
    "requestSave(*) requestSave(*) lockComment(*) commitSave lockComment(*) commitSave",
    valueIs("unseenTextLost", true),
    valueIs("comment", 0, "at"),
  ),
  "formal/mutants/agent-page-reads-joins-started.tla.ts": mutant(
    "agent-page-reads",
    "noRequestJoinsAnOlderRead",
    "askForPage beginRead changeTask askForPage answerPage(0)",
    valueIs("stale", true),
  ),
  "formal/mutants/agent-task-cursor-live-boundary.tla.ts": mutant(
    "agent-task-cursor",
    "continuationKeepsItsBoundary",
    "firstPage changeBoundaryStatus nextPage",
    valueIs("seen", [1, 0, 1, 2, 3]),
  ),
  "formal/mutants/saved-answers-no-session-check.tla.ts": mutant(
    "saved-answers",
    "endedSessionAnswersStayDeleted",
    "startRequest endSession readBody(0) runNextWrite runNextWrite",
    valueIs("saved", 0),
    valueIs("deletedBefore", 1),
    valueIs("answers", 0, 0, "session"),
  ),
  "formal/mutants/team-saved-answers-no-deletion-check.tla.ts": mutant(
    "team-saved-answers",
    "deletedAnswersStayGone",
    "startRead learnAboutDeletion finishRead",
    valueIs("saved", 0),
    valueIs("showedLateAnswer", true),
  ),
  "formal/mutants/workspace-view-paging-disables-during-refresh.tla.ts": mutant(
    "workspace-view-paging",
    "pagingKeepsFocus",
    "tabToMore startRefresh",
    valueIs("focus", "lost"),
  ),
  "formal/mutants/workspace-view-reads-accepts-old-conditions.tla.ts": mutant(
    "workspace-view-reads",
    "onlyMatchingTasksAppear",
    "startPage changeConditions finishPage",
    valueIs("shown", true),
  ),
  "formal/mutants/workspace-view-reads-accepts-old-page.tla.ts": mutant(
    "workspace-view-reads",
    "onlyReadableTasksAppear",
    "startPage loseTeam finishPage",
    valueIs("shown", true),
  ),
  "formal/mutants/team-list-answers-no-account-check.tla.ts": mutant(
    "team-list-answers",
    "savedListBelongsToCurrentAccount",
    "selectSavedList switchAccount finishSavedList",
    valueIs("showedAnotherAccount", true),
  ),
  "formal/mutants/team-list-answers-no-current-check.tla.ts": mutant(
    "team-list-answers",
    "savedListDoesNotReplaceCurrent",
    "selectSavedList receiveCurrentList finishSavedList",
    valueIs("replacedCurrent", true),
  ),
  "formal/mutants/saved-answers-no-latest-check.tla.ts": mutant(
    "saved-answers",
    "queuedWritesCheckOrder",
    "readBody(*) readBody(*) runNextWrite",
    valueIs("obsoleteWrite", true),
  ),
  "formal/mutants/saved-answers-arrival-order.tla.ts": mutant(
    "saved-answers",
    "laterAnswerIsNotReplaced",
    "startRequest startRequest readBody(1) runNextWrite readBody(0) runNextWrite",
    valueIs("saved", 0),
    valueIs("answers", true, 1, "written"),
  ),
  "formal/mutants/saved-answers-count-interrupted.tla.ts": mutant(
    "saved-answers",
    "completeAnswerSurvives",
    "startRequest startRequest interruptBody runNextWrite",
    valueIs("interrupted", true),
    valueIs("latest", 1),
  ),
  "formal/mutants/saved-answers-ignore-401.tla.ts": mutant(
    "saved-answers",
    "lostPersonRequestShowsNothing",
    'runNextWrite receive401("unauthenticated")',
    valueIs("refusal", "expired"),
    valueIs("saved", 0),
  ),
  "formal/mutants/saved-answers-any-401.tla.ts": mutant(
    "saved-answers",
    "refusalKeepsSession",
    "runNextWrite receive401(*)",
    valueIs("refusal", "other"),
    valueIs("session", 1),
  ),
  "formal/mutants/saved-answers-keep-task.tla.ts": mutant(
    "saved-answers",
    "onlyDeniedTaskIsRemoved",
    "runNextWrite denyTask(*)",
    valueIs("denied", true),
    valueIs("task", true, "timeline"),
  ),
  "formal/mutants/saved-answers-all-tasks.tla.ts": mutant(
    "saved-answers",
    "onlyDeniedTaskIsRemoved",
    "runNextWrite denyTask(*)",
    valueIs("denied", true),
    valueIs("otherTask", false),
  ),
  "formal/mutants/sub-task-queue-new-key.tla.ts": mutant(
    "sub-task-queue",
    "noSubTaskIsMadeTwice",
    "enterTitle sendNext reachServer(0) loseAnswer(0) sendAgain(0) sendNext reachServer(1)",
    valueIs("made", 0, 0, "title"),
    valueIs("made", 0, 1, "title"),
  ),
  "formal/mutants/sub-task-queue-drop-unsaved.tla.ts": mutant(
    "sub-task-queue",
    "everyTypedTitleIsAccountedFor",
    "enterTitle sendNext loseAnswer(0)",
    valueIs("typed", 1),
  ),
  "formal/mutants/sub-task-queue-no-wait.tla.ts": mutant(
    "sub-task-queue",
    "titlesAreSavedInTheOrderTyped",
    "enterTitle enterTitle sendNext sendNext reachServer(1) reachServer(0)",
    valueIs("made", 1, 0, "title"),
    valueIs("made", 0, 1, "title"),
  ),
  "formal/mutants/unsent-text-new-key.tla.ts": mutant(
    "unsent-text",
    "noTextIsSavedTwice",
    "confirmText sendText(0,0) reachServer(0) reloadTab(0) sendText(0,0) reachServer(1)",
    valueIs("saved", 0, 0, "text"),
    valueIs("saved", 0, 1, "text"),
  ),
  "formal/mutants/unsent-text-drop-lost.tla.ts": mutant(
    "unsent-text",
    "everyTextIsAccountedFor",
    "confirmText sendText(0,0) loseAnswer(0)",
    valueIs("confirmed", 1),
    valueIs("saved", []),
  ),
  "formal/mutants/text-delivery-result-denies-delivery.tla.ts": mutant(
    "text-delivery-result",
    "aStoredTextIsNeverCalledUnsent",
    "send store loseAnswer send refuse",
    valueIs("stored", true),
    valueIs("accessible", false),
    valueIs("result", "not sent"),
  ),
  "formal/mutants/unsent-text-any-place.tla.ts": mutant(
    "unsent-text",
    "textsAreSavedInTheOrderConfirmed",
    "confirmText confirmText copyTab sendText(0,0) sendText(1,1) reachServer(1) reachServer(0)",
    valueIs("saved", 1, 0, "text"),
    valueIs("saved", 0, 1, "text"),
  ),
  "formal/mutants/unsent-text-keep-for-another.tla.ts": mutant(
    "unsent-text",
    "noTextIsSavedAsAnother",
    "confirmText signInAsOther noticeOther(0) sendText(0,0) reachServer(0)",
    valueIs("saved", "grace", 0, "as"),
  ),
  "formal/mutants/unsent-text-no-person.tla.ts": mutant(
    "unsent-text",
    "noTextIsSavedAsAnother",
    "confirmText sendText(0,0) signInAsOther reachServer(0)",
    valueIs("saved", "grace", 0, "as"),
    valueIs("requests", "ada", 0, "by"),
  ),
  "formal/mutants/unsent-text-send-after-a-day.tla.ts": mutant(
    "unsent-text",
    "noTextIsSavedTwice",
    "confirmText sendText(0,0) reachServer(0) loseAnswer(0) forgetKeys sendText(0,0) reachServer(1)",
    valueIs("saved", 0, 0, "text"),
    valueIs("saved", 0, 1, "text"),
  ),
  "formal/mutants/project-text-retry-over-unseen.tla.ts": mutant(
    "project-text",
    "writesReplaceOnlyShownText",
    "changeText save readAfterRefusal save",
    valueIs("shown", 0),
    valueIs("replaced", 1),
  ),
  "formal/mutants/project-drafts-ignore-matching-read.tla.ts": mutant(
    "project-drafts",
    "confirmedProjectTextsAreCleared",
    "writeElsewhere(*,1) patch(*) readAfterRefusal(*)",
    describes("a matching read leaves its draft queued", (last) =>
      [0, 1].some(
        (index) =>
          at(field(last, "drafts"), index, "step") === "read" &&
          at(field(last, "drafts"), index, "queued") === true,
      ),
    ),
  ),
  "formal/mutants/project-drafts-restore-discarded-text.tla.ts": mutant(
    "project-drafts",
    "discardedProjectTextsStayCleared",
    "patch(*) discard(*) loseSaveAnswer(*)",
    describes("a lost answer restores a discarded draft", (last) =>
      [0, 1].some(
        (index) =>
          at(field(last, "drafts"), index, "discarded") === true &&
          at(field(last, "drafts"), index, "queued") === true,
      ),
    ),
  ),
  "formal/mutants/task-updates-new-key.tla.ts": mutant(
    "task-updates",
    "noStepIsSavedTwice",
    "leaveStatusOut callTool(*) callTool(*) reachServer(*) reachServer(*)",
    valueIs("saved", "comment", 0, "step"),
    valueIs("saved", "comment", 1, "step"),
  ),
  "formal/mutants/task-updates-comment-after-loss.tla.ts": mutant(
    "task-updates",
    "commentFollowsStatus",
    "callTool(*) loseAnswer(0) reachServer(1)",
    valueIs("saved", "comment", 0, "step"),
  ),
  "formal/mutants/archive-undo-no-version.tla.ts": mutant(
    "archive-undo",
    "othersChangesStay",
    "send(*) changeByOther(*) undo",
    valueIs("changeLost", true),
  ),
  "formal/mutants/workspace-views-replace.tla.ts": mutant(
    "workspace-views",
    "untouchedTeamsStay",
    "loseTeam openView saveName",
    valueIs("team", false),
  ),
  "formal/mutants/favorite-moves-no-lock.tla.ts": mutant(
    "favorite-moves",
    "movesFollowOneAnother",
    "readList(*,*,*) readList(*,*,*) saveMove(*) saveMove(*)",
    valueIs("saved", 2),
  ),
  "formal/mutants/thread-resolution-read-before-lock.tla.ts": mutant(
    "thread-resolution",
    "resolutionChangesOnceOnLiveThread",
    "beginResolve(*) lockForDelete commitDelete lockComment(*) commitResolve",
    valueIs("badTransition", true),
  ),
  "formal/mutants/thread-resolution-unheld-access.tla.ts": mutant(
    "thread-resolution",
    "removedCallerCannotResolve",
    "beginResolve(0) commitResolve",
    valueIs("unauthorizedWrite", true),
    valueIs("member0", false),
  ),
  "formal/mutants/delegate-many-new-key.tla.ts": mutant(
    "delegate-many",
    "atMostOneDelegation",
    "send(true) changeByOther(*) retry",
    valueIs("delegations", 2),
  ),
  "formal/mutants/delegate-many-no-version.tla.ts": mutant(
    "delegate-many",
    "concurrentHandoffsStay",
    'send(false) changeByOther(*) changeByOther("redelegate") undo',
    valueIs("changeLost", true),
  ),
  "formal/mutants/label-undo-replace-labels.tla.ts": mutant(
    "label-undo",
    "laterLabelsStay",
    "addLabel(*) send readLatest retry",
    valueIs("labels", 1),
  ),
  "formal/mutants/templates-before-lock.tla.ts": mutant(
    "templates",
    "teamHasRoom",
    "requestTemplate requestTemplate commitTemplate commitTemplate",
    valueIs("count", 51),
  ),
  "formal/mutants/label-row-order-reversed.tla.ts": mutant(
    "label-row-order",
    "noDeadlock",
    "advance(*) advance(*)",
    valueIs("held", ["assign", "convert"]),
  ),
  "formal/mutants/label-writes-read-before-turn.tla.ts": mutant(
    "label-writes",
    "savedLabelsFollowChoices",
    "chooseLabel(*) chooseLabel(*) saveLabel saveLabel",
    valueIs("version", 1),
  ),
  "formal/mutants/oauth-grant-issue-for-approver.tla.ts": mutant(
    "oauth-grant",
    "tokenActsAsGrantSubject",
    'checkApproval("coder") commitApproval exchangeCode(0)',
    valueIs("grants", "coder", 0, "subject"),
    valueIs("grants", "approver", 0, "token"),
  ),
  "formal/mutants/oauth-grant-demotion-keeps-grant.tla.ts": mutant(
    "oauth-grant",
    "endedGrantsStayEnded",
    "checkApproval(*) commitApproval demoteApprover",
    valueIs("approver", "member"),
    valueIs("endedSlots", true, 0),
    describes(
      "the ended grant is still in its slot",
      (last) => at(field(last, "grants"), 0) !== null,
    ),
  ),
  "formal/mutants/oauth-grant-restore-after-promote.tla.ts": mutant(
    "oauth-grant",
    "endedGrantsStayEnded",
    'checkApproval("coder") commitApproval demoteApprover restoreApprover',
    valueIs("approver", "admin"),
    valueIs("endedSlots", true, 0),
    valueIs("grants", "coder", 0, "subject"),
  ),
  "formal/mutants/oauth-grant-no-agent-lock.tla.ts": mutant(
    "oauth-grant",
    "liveAgentGrantIsEntitled",
    'checkApproval("coder") deactivateAgent("coder") commitApproval',
    valueIs("agentActive", false, "coder"),
    valueIs("grants", "coder", 0, "subject"),
  ),
  "formal/mutants/oauth-grant-fall-back-to-approver.tla.ts": mutant(
    "oauth-grant",
    "agentGrantNeedsChoice",
    "checkApproval(*) commitApproval",
    describes(
      "the chosen agent was unavailable and the grant acts as the approver",
      (last) =>
        at(field(last, "grants"), 0, "choice") !== "approver" &&
        at(field(last, "grants"), 0, "subject") === "approver",
    ),
  ),
  "formal/mutants/visibility-read-before-head-lock.tla.ts": mutant(
    "visibility",
    "teamPublicMatchesLogOrder",
    "readVisibility(*) beginChange lockHeadForChange commitChange lockHead(*) commitWrite(*)",
    valueIs("visibility", "public"),
    valueIs("log", "public", 0, "to"),
    valueIs("log", false, 1, "teamPublic"),
  ),
  "formal/mutants/visibility-match-current-visibility.tla.ts": mutant(
    "visibility",
    "webhookQueuesPublicTimeAndChanges",
    "lockHead(*) readVisibility(*) commitWrite(*) beginChange lockHeadForChange commitChange fanOut",
    valueIs("visibility", "public"),
    valueIs("log", false, 0, "teamPublic"),
    valueIs("queued", [0]),
  ),
  "formal/mutants/visibility-hide-closing.tla.ts": mutant(
    "visibility",
    "webhookQueuesPublicTimeAndChanges",
    "commitChange beginChange lockHeadForChange commitChange fanOut fanOut",
    valueIs("visibility", "private"),
    valueIs("log", false, 1, "teamPublic"),
    valueIs("queued", [0]),
  ),
  "formal/mutants/team-purge-generation.tla.ts": mutant(
    "team-purge",
    "currentDeletionOnly",
    "replaceDeletion commitPart(*)",
    valueIs("stale", true),
  ),
  "formal/mutants/team-purge-links.tla.ts": mutant(
    "team-purge",
    "noRemovalAcrossTeams",
    "addLink commitPart(*) commitPart(*)",
    valueIs("crossed", true),
  ),
  "formal/mutants/team-purge-finish.tla.ts": mutant(
    "team-purge",
    "finishOnce",
    "commitPart(*) commitPart(*) commitPart(*) commitPart(*) commitPart(*)",
    valueIs("finishes", 2),
  ),
  "formal/mutants/team-purge-lock-order-cascade.tla.ts": mutant(
    "team-purge-lock-order",
    "purgeWorkersNeverDeadlock",
    'start(*,"final") start(*,"final") advance(*) advance(*)',
    valueIs("part", ["final", "final"]),
    valueIs("taken", [1, 1]),
  ),
  "formal/mutants/team-deletion-late-write.tla.ts": mutant(
    "team-deletion",
    "noLateWrite",
    "removeTeam removeTeam write(*) write(*) write(*)",
    valueIs("lateWrite", true),
  ),
  "formal/mutants/team-deletion-stale-restore.tla.ts": mutant(
    "team-deletion",
    "removalIsFinal",
    "removeTeam removeTeam requestRestore reachDeadline purge restore",
    valueIs("purged", true),
    valueIs("restored", true),
  ),
  "formal/mutants/team-deletion-reversed.tla.ts": mutant(
    "team-deletion",
    "noDeadlock",
    "write(*) write(*)",
    valueIs("held", ["move", "edit"]),
  ),
  "formal/mutants/team-confirmation-count-only.tla.ts": mutant(
    "team-confirmation",
    "deletedProjectMatchesPreview",
    "assignLead removeTeam preview replaceProject confirm",
    valueIs("previewed", 1),
    valueIs("ledProject", 2),
    valueIs("deleted", true),
  ),
  "formal/mutants/team-confirmation-trust-preview.tla.ts": mutant(
    "team-confirmation",
    "deletedTeamHasNoBlockers",
    "preview linkTasks confirm",
    valueIs("crossingLink", true),
    valueIs("deleted", true),
  ),
  "formal/mutants/team-deletion-preview-read-committed.tla.ts": mutant(
    "team-deletion-preview",
    "previewMatchesSnapshot",
    "beginPreview readCounts changeTeam readLinks",
    valueIs("count", 0),
    valueIs("links", 1),
  ),
  "formal/mutants/project-updates-before-lock.tla.ts": mutant(
    "project-updates",
    "projectWritableAtPost",
    "beginPost loseAccessOrArchive lockProject commitPost",
    valueIs("postedAfterLoss", true),
  ),
  "formal/mutants/joinable-team-description-split-read.tla.ts": mutant(
    "joinable-team-description",
    "privateDescriptionStaysPrivate",
    "beginRead makePrivate updatePrivateDescription finishRead",
    valueIs("disclosedPrivateText", true),
  ),
  "formal/mutants/team-writes-read-before-lock.tla.ts": mutant(
    "team-writes",
    "delegateCanReadTeam",
    "beginWrite lockTeamForChange commitChange lockTeam lockMembership commitDelegation",
    valueIs("visibility", "private"),
    valueIs("joined", false),
    valueIs("delegated", true),
  ),
  "formal/mutants/team-changes-unheld-row.tla.ts": mutant(
    "team-changes",
    "changeWrittenByTeamAdmin",
    "holdMembership joinAsAdmin decide lockMembershipForRemoval commitMembership commitChange",
    valueIs("role", "none"),
    valueIs("writtenAs", "none"),
  ),
  "formal/mutants/team-event-read-ignore-cutoff.tla.ts": mutant(
    "team-event-read",
    "oldSendStartedBeforeDeletion",
    "queueOldEvent deleteTeam restoreTeam startSend",
    valueIs("startedAt", "restored"),
  ),
  "formal/mutants/team-event-read-changing-head.tla.ts": mutant(
    "team-event-read",
    "pageUsesOneSnapshot",
    "beginRead deleteTeam finishRead",
    valueIs("stage", "deleted"),
    valueIs("result", "active", "stage"),
    valueIs("result", true, "oldEvent"),
    valueIs("result", true, "changed"),
  ),
  "formal/mutants/subscribers-read-before-lock.tla.ts": mutant(
    "subscribers",
    "subscribedPersonCouldRead",
    "beginSubscribe lockAccountForChange commitAccountChange lockAccount join lockMembership decide commitSubscribe",
    valueIs("active", false),
    valueIs("joined", true),
    valueIs("admittedReader", false),
  ),
  "formal/mutants/subscribers-free-read.tla.ts": mutant(
    "subscribers",
    "subscribedPersonCouldRead",
    "beginSubscribe lockAccount lockMembership join decide lockMembershipForRemoval commitRemoval commitSubscribe",
    valueIs("active", true),
    valueIs("joined", false),
    valueIs("admittedReader", false),
  ),
  "formal/mutants/content-read-unchecked.tla.ts": mutant(
    "content-read",
    "contentOnlyReadWithAccess",
    "checkAccess moveTask readContent",
    valueIs("team", "b"),
    valueIs("delivered", true),
    valueIs("deliveredWithAccess", false),
  ),

  "formal/coverage/event-log-poll-full-page.tla.ts": cover(
    "event-log",
    "FullPoll",
    "beginWrite(*,2) commitWrite(*) beginPoll(1) finishPoll",
    valueIs("lastPoll", 2, "head"),
    valueIs("read", [1]),
    valueIs("after", 1),
  ),
  "formal/coverage/event-log-poll-short-page.tla.ts": cover(
    "event-log",
    "ShortPoll",
    "beginWrite(*,2) commitWrite(*) beginPoll(2) finishPoll",
    valueIs("lastPoll", 2, "head"),
    valueIs("read", [1]),
    valueIs("after", 2),
  ),
  "formal/coverage/event-log-poll-empty-page.tla.ts": cover(
    "event-log",
    "EmptyPoll",
    "commitWrite(*) beginPoll(1) finishPoll beginPoll(*) finishPoll",
    valueIs("lastPoll", [], "page"),
    valueIs("lastPoll", 1, "after"),
    valueIs("after", 2),
  ),
  "formal/coverage/event-log-claim.tla.ts": cover(
    "event-log",
    "Claim",
    "startDeliverySearch(3) claimDelivery(0)",
    valueIs("liveOwner", 0),
    valueIs("claims", "claimed", 0, "phase"),
    claimed,
  ),
  "formal/coverage/event-log-first-send.tla.ts": cover(
    "event-log",
    "FirstSend",
    `startDeliverySearch(1) beginFanOut commitFanOut claimDelivery(0) beginRenewal(0) renewDelivery(0,false) checkBeforeSetup(0) ${firstWrite}`,
    lastWire("prevSeq", "0"),
    lastWire("id", "event-1"),
  ),
  "formal/coverage/event-log-renewal-refused.tla.ts": cover(
    "event-log",
    "RefusedRenewal",
    expiryDuringRenewal,
    valueIs("claims", "renewal-refused", 0, "phase"),
    valueIs("sent", []),
    claimed,
  ),
  "formal/coverage/event-log-send-after-renewal-expiry.tla.ts": {
    ...cover(
      "event-log",
      "SendAfterRenewalExpiry",
      `${initialSetup} checkSendBudget(0,false) pauseBeyondMargin(0) sendDelivery(0)`,
      lastWire("expiredAtSend", true),
      valueIs("renewed", true, 0),
      valueIs("liveOwner", null),
    ),
    allowPauseBeyondMargin: true,
  },
  "formal/coverage/event-log-expired-budget-refused.tla.ts": cover(
    "event-log",
    "ExpiredBudgetRefused",
    `${initialSetup} expireClaim(0) checkSendBudget(0,false) destroyUnwrittenRequest(0) handleSendRefusal(0) recordDelivery(0)`,
    valueIs("claims", "recorded", 0, "phase"),
    valueIs("claims", "failed", 0, "outcome"),
    valueIs("expired", true, 0),
    valueIs("firstBudgetRefusedAfterExpiry", true),
    valueIs("renewed", true, 0),
    valueIs("claims", true, 0, "setupStarted"),
    valueIs("sent", []),
    valueIs("liveOwner", null),
    claimed,
    unchangedClaim,
  ),
  "formal/coverage/event-log-renewal-budget-refusal-retries.tla.ts": cover(
    "event-log",
    "RenewalBudgetRefusalRetries",
    `${firstClaim} renewDelivery(0,true) checkBeforeSetup(0) handleSendRefusal(0) recordDelivery(0)`,
    valueIs("claims", "recorded", 0, "phase"),
    valueIs("claims", "failed", 0, "outcome"),
    valueIs("claims", false, 0, "setupStarted"),
    valueIs("renewed", true, 0),
    valueIs("liveOwner", null),
    valueIs("sent", []),
    describes(
      "renewal consumes the fixed budget, and the live owner records attempt 1 with a future retry",
      (last, before, steps) => {
        const begin = steps.find(({ name }) => name === "beginRenewal");
        const refusal = steps.find(({ name }) => name === "checkBeforeSetup");
        const claims = field(refusal, "claims");
        const deadline = at(claims, 0, "sendDeadline");
        return (
          deadline === at(field(begin, "claims"), 0, "sendDeadline") &&
          Number(field(begin, "now")) < Number(deadline) &&
          Number(deadline) <= Number(field(refusal, "now")) &&
          Number(field(refusal, "now")) < Number(at(claims, 0, "token")) &&
          at(claims, 0, "phase") === "setup-refused" &&
          field(refusal, "liveOwner") === 0 &&
          field(before, "liveOwner") === 0 &&
          at(rowOf(before), "attempt") === 0 &&
          at(rowOf(last), "state") === "pending" &&
          at(rowOf(last), "attempt") === 1 &&
          Number(at(rowOf(last), "nextAttemptAt")) >
            Number(at(claims, 0, "token"))
        );
      },
    ),
  ),
  "formal/coverage/event-log-stale-record.tla.ts": cover(
    "event-log",
    "StaleRecord",
    staleInterleaving,
    valueIs("liveOwner", 1),
    unchangedClaim,
  ),
  "formal/coverage/event-log-expiry-during-http.tla.ts": cover(
    "event-log",
    "ExpiryDuringHttp",
    `${initialSend} expireClaim(0) claimDelivery(1) receiveResponse(0,"accepted") recordDelivery(0)`,
    describes(
      "the lease expired with the request outstanding",
      (_last, _before, steps) => {
        const expiry = steps.find(
          (step) => step.name === "expireClaim" && step.args[0] === 0,
        );
        const claims = field(expiry, "claims");
        return (
          at(claims, 0, "phase") === "sent" &&
          at(claims, 0, "token") === field(expiry, "now") &&
          at(claims, 1) === null &&
          at(field(expiry, "sent"), 0, "expiredAtSend") === false
        );
      },
    ),
    valueIs("claims", "recorded", 0, "phase"),
    valueIs("claims", "accepted", 0, "outcome"),
    valueIs("liveOwner", 1),
    unchangedClaim,
  ),
  "formal/coverage/event-log-retry.tla.ts": cover(
    "event-log",
    "Retry",
    retry,
    lastWire("attempt", 2),
    describes(
      "the retry sends the same ID",
      (last) =>
        stringAt(field(last, "sent"), 0, "id") ===
        stringAt(field(last, "sent"), 1, "id"),
    ),
  ),
  "formal/coverage/event-log-replay-before-fanout.tla.ts": cover(
    "event-log",
    "ReplayBeforeFanOut",
    `startDeliverySearch(*) replayDelivery beginFanOut commitFanOut claimDelivery(0) beginRenewal(0) renewDelivery(0,false) checkBeforeSetup(0) ${firstWrite}`,
    lastWire("prevSeq", null),
    describes(
      "fan-out retained the replay row's null predecessor",
      (last) => at(rowOf(last), "prevSeq") === null,
    ),
  ),
  "formal/coverage/event-log-replay-after-success.tla.ts": cover(
    "event-log",
    "ReplayAfterSuccess",
    `${initialSend} receiveResponse(0,"accepted") recordDelivery(0) replayDelivery claimDelivery(1)`,
    valueIs("replay", "reset"),
    valueIs("liveOwner", 1),
    valueIs("claims", 1, 1, "attempt"),
    describes(
      "success retains the future lease deadline, replay makes the row due, and worker 1 claims it at the same time",
      (last, before, steps) => {
        const record = steps.at(-3);
        const now = field(last, "now");
        if (
          record?.name !== "recordDelivery" ||
          before.name !== "replayDelivery" ||
          typeof now !== "number"
        )
          return false;
        const succeeded = rowOf(record);
        const deadline = at(succeeded, "nextAttemptAt");
        const replayed = rowOf(before);
        return (
          at(succeeded, "state") === "succeeded" &&
          typeof deadline === "number" &&
          deadline > now &&
          deadline === at(field(record, "claims"), 0, "token") &&
          field(record, "now") === now &&
          field(before, "now") === now &&
          at(replayed, "state") === "pending" &&
          at(replayed, "attempt") === 0 &&
          at(replayed, "nextAttemptAt") === now &&
          typeof at(replayed, "prevSeq") === "string" &&
          at(replayed, "prevSeq") === at(succeeded, "prevSeq")
        );
      },
    ),
  ),
  "formal/coverage/graph-blocking-cycle.tla.ts": cover(
    "graph",
    "BlockingCycle",
    'chooseGraph("blocking",true) requestLink("first","beta","alpha") checkLink("first")',
    valueIs("pending", "dependency-cycle", "first", "result", "problem"),
  ),
  "formal/coverage/graph-parent-cycle.tla.ts": cover(
    "graph",
    "ParentCycle",
    'chooseGraph("parent",true) requestLink("first","beta","alpha") checkLink("first")',
    valueIs("pending", "task-tree-cycle", "first", "result", "problem"),
  ),
  "formal/coverage/graph-mixed-rollback.tla.ts": cover(
    "graph",
    "MixedRollback",
    mixedPatch,
    valueIs("mixedRollback", true),
    valueIs("parents", [], "alpha"),
    valueIs("blocking", ["beta"], "alpha"),
    valueIs("blocking", [], "beta"),
  ),
  "formal/coverage/graph-mixed-success.tla.ts": cover(
    "graph",
    "MixedSuccess",
    'chooseGraph("mixed",false) requestLink("first","alpha","gamma") checkLink("first") checkMixedBlocking("first") commitLink("first")',
    valueIs("parents", ["gamma"], "alpha"),
    valueIs("blocking", ["alpha"], "beta"),
    describes(
      "both links first appear at commit",
      (_last, before) =>
        tuple(at(field(before, "parents"), "alpha")).length === 0 &&
        tuple(at(field(before, "blocking"), "beta")).length === 0 &&
        at(field(before, "pending"), "first", "stagedParent", "parent") ===
          "gamma" &&
        at(field(before, "pending"), "first", "result", "created") === true,
    ),
  ),
  "formal/coverage/graph-parent-changed.tla.ts": cover(
    "graph",
    "ParentChanged",
    'chooseGraph("parent",*) requestLink("first",*,*) checkLink("first") commitLink("first")',
    valueIs("parentWrite", "changed"),
    describes(
      "the parent map gained a link",
      (last, before) =>
        edgeCount(last, "parents") > edgeCount(before, "parents"),
    ),
  ),
  "formal/coverage/graph-parent-cleared.tla.ts": cover(
    "graph",
    "ParentCleared",
    'chooseGraph("parent",true) requestLink("first","alpha","none") checkLink("first") commitLink("first")',
    valueIs("parentWrite", "cleared"),
    valueIs("parents", [], "alpha"),
  ),
  "formal/coverage/graph-parent-unchanged.tla.ts": cover(
    "graph",
    "ParentUnchanged",
    'chooseGraph("parent",*) requestLink("first",*,*) checkLink("first") commitLink("first")',
    valueIs("parentWrite", "unchanged"),
    describes(
      "an unchanged parent left the map intact",
      (last, before) =>
        JSON.stringify(field(last, "parents")) ===
        JSON.stringify(field(before, "parents")),
    ),
  ),
  "formal/coverage/headers-retry-after-move.tla.ts": cover(
    "headers",
    "RetryAfterMove",
    "readSubscription commitUpdate(*) sendRequest recordFailure(true) readSubscription sendRequest",
    valueIs("sent", "old", 0, "headersFor"),
    valueIs("sent", "new", 1, "url"),
    valueIs("sent", null, 1, "headersFor"),
  ),
  "formal/coverage/repeated-writes-repeat-saved.tla.ts": cover(
    "repeated-writes",
    "RepeatSaved",
    "beginWrite send readLatest repeat",
    valueIs("savedByRepeat", true),
    valueIs("unseenChangeLost", false),
  ),
  "formal/coverage/in-flight-later-claim-during-earlier.tla.ts": cover(
    "in-flight",
    "LaterClaimDuringEarlier",
    'beginPass claimDue finishSend("quiet") beginPass claimDue',
    valueIs("sending", 2, "slow"),
    valueIs("batchesOverlapped", false),
  ),
  "formal/coverage/inbox-stale-snooze.tla.ts": cover(
    "inbox",
    "StaleSnooze",
    afterView("snooze"),
    describes(
      "the viewed row has a deadline and the newer row stays awake",
      (last, before) => {
        const { viewed, newer } = arrivalRows(before, last);
        return at(viewed, "deadline") === 1 && at(newer, "deadline") === null;
      },
    ),
  ),
  "formal/coverage/inbox-post-view-read.tla.ts": cover(
    "inbox",
    "PostViewRead",
    afterView("read"),
    describes(
      "the viewed row is read and the newer row stays unread",
      (last, before) => {
        const { viewed, newer } = arrivalRows(before, last);
        return at(viewed, "read") === true && at(newer, "read") === false;
      },
    ),
  ),
  "formal/coverage/oauth-grant-two-agents.tla.ts": cover(
    "oauth-grant",
    "TwoAgents",
    'checkApproval("coder") commitApproval checkApproval("writer") commitApproval refreshToken(*)',
    valueIs("grants", "coder", 0, "token"),
    valueIs("grants", "writer", 1, "token"),
  ),
  "formal/counterexamples/event-log-pause-after-budget-check.tla.ts": {
    ...witness(
      "counterexample",
      "event-log",
      "deliveredOnlyWithRetry",
      `${initialSetup} checkSendBudget(0,false) pauseBeyondMargin(0) ${nextSend} sendDelivery(0)`,
      ...expiredWorkerSendsSecond,
    ),
    allowPauseBeyondMargin: true,
  },
} satisfies Record<string, Expected>;

function edgeCount(step: Step, graph: "parents" | "blocking"): number {
  const edges = field(step, graph);
  return ["alpha", "beta", "gamma"].reduce(
    (count, from) => count + tuple(at(edges, from)).length,
    0,
  );
}

function reciprocal(step: Step, graph: "parents" | "blocking") {
  const edges = field(step, graph);
  return ["alpha", "beta", "gamma"].some((from) =>
    tuple(at(edges, from)).some(
      (to) =>
        typeof to === "string" &&
        to !== from &&
        tuple(at(edges, to)).includes(from),
    ),
  );
}
