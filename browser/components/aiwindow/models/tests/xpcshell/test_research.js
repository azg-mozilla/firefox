/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

do_get_profile();

const {
  MAX_ACTIVE_REPORTS,
  MAX_SELECTED_TABS,
  PREF_RESEARCH_ENABLED,
  RESEARCH_PROMPT_MODULES,
  RESEARCH_DECISIONS,
  RESEARCH_STATUS,
  RESEARCH_STEP_CODES,
  RESEARCH_UPDATE_EVENT,
  Research,
  ResearchBlockedError,
  ResearchDisabledError,
  ResearchLimitError,
  ResearchRunner,
  formatClarifyingAnswers,
  normalizeTabs,
  startReport,
} = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/models/agents/Research.sys.mjs"
);
const { AITAB_PAGE_TYPES } = ChromeUtils.importESModule(
  "moz-src:///browser/components/aiwindow/ui/modules/AITabPageTypes.sys.mjs"
);

// Builds deterministic fake dependencies for ResearchRunner / Research tests.
function createMockDeps({
  modelResponses = [],
  searchHandler = null,
  pageContentHandler = null,
  generateAITabHandler = null,
  persistHandler = null,
  deleteHandler = null,
} = {}) {
  const calls = {
    conversations: [],
    modelInputs: [],
    searches: [],
    pageContent: [],
    generateAITab: [],
    persistedPages: [],
    deletedSlugs: [],
  };
  let responseIndex = 0;

  return {
    calls,
    deps: {
      async buildConversation(flowId) {
        const conv = makeConversation();
        conv.id = `conv-${calls.conversations.length + 1}`;
        conv.flowId = flowId;
        conv.systemMessage = "";
        conv.userMessages = [];
        conv.seenUrls = new Set();
        conv.serpUrlsForAnonymousFetch = new Set();
        conv.addSeenUrls = urls => {
          for (const url of urls) {
            conv.seenUrls.add(url);
          }
        };
        conv.addSerpUrlsForAnonymousFetch = urls => {
          for (const url of urls) {
            conv.serpUrlsForAnonymousFetch.add(url);
          }
        };
        conv.setSystemMessage = msg => {
          conv.systemMessage = msg;
        };
        conv.addUserMessage = msg => {
          conv.userMessages.push(msg);
        };
        conv.run = async options => {
          calls.modelInputs.push({
            system: conv.systemMessage,
            user: conv.userMessages.at(-1),
            options,
            security: {
              privateData: conv.securityProperties.privateData,
              untrustedInput: conv.securityProperties.untrustedInput,
            },
          });
          const next = modelResponses[responseIndex++];
          if (typeof next === "function") {
            return next(options, conv);
          }
          if (next === undefined) {
            throw new Error(
              `Unexpected model call #${responseIndex} with no mocked response`
            );
          }
          return { finalOutput: next };
        };
        calls.conversations.push(conv);
        return conv;
      },
      async getToken() {
        return "mock-token";
      },
      async search(query, options) {
        calls.searches.push({ query, options });
        if (searchHandler) {
          return searchHandler(query, options);
        }
        return {
          results: [
            {
              title: `Result for ${query}`,
              url: `https://example.com/${encodeURIComponent(query)}`,
              snippet: `Snippet about ${query}`,
            },
          ],
        };
      },
      async getPageContent(args, conv) {
        calls.pageContent.push({ args, conv });
        if (pageContentHandler) {
          return pageContentHandler(args, conv);
        }
        return args.url_list.map(url => ({
          url,
          ok: true,
          content: `Extracted body for ${url}`,
        }));
      },
      async generateAITab(options, conv) {
        calls.generateAITab.push({ options, conv });
        if (generateAITabHandler) {
          return generateAITabHandler(options, conv);
        }
        return {
          metadata: {
            id: "havasupai-cold-night-kit",
            title: "Pack for 35 degree nights",
            pageType: options.pageType,
            toolConvId: "tool-conv-1",
            howCreated: "chat",
            context: {
              creationPrompt: options.focus,
              urlsUsed: [],
              relevantMemories: [],
            },
          },
          surface: { surfaceId: "s1", components: [] },
        };
      },
      async persistAITabPage(result, conv) {
        calls.persistedPages.push({ result, conv });
        if (persistHandler) {
          return persistHandler(result, conv);
        }
        return {
          slug: result.metadata.id,
          title: result.metadata.title,
          pageType: result.metadata.pageType,
        };
      },
      async deleteAITabPage(slug) {
        calls.deletedSlugs.push(slug);
        if (deleteHandler) {
          await deleteHandler(slug);
        }
      },
      buildViewerURL(slug) {
        return `about:smartpage?page=${encodeURIComponent(slug)}`;
      },
    },
  };
}

add_task(function test_normalize_tabs_and_format_answers() {
  const manyTabs = [
    { url: "about:preferences", title: "Settings" },
    { url: "https://a.example/1", title: "One" },
    { url: "https://a.example/1", title: "Dup" },
    { url: "https://b.example/2", title: "Two" },
    { url: "https://c.example/3", title: "Three" },
    { url: "https://d.example/4", title: "Four" },
    { url: "https://e.example/5", title: "Five" },
    { url: "https://f.example/6", title: "Six" },
  ];
  const normalized = normalizeTabs(manyTabs);
  Assert.equal(
    normalized.length,
    MAX_SELECTED_TABS,
    "Tabs should filter non-http URLs, dedupe, and cap at MAX_SELECTED_TABS"
  );
  Assert.equal(normalized[0].url, "https://a.example/1");

  const formatted = formatClarifyingAnswers([
    {
      questionId: "q1",
      questionIndex: 0,
      optionId: "opt1",
      text: "Under $300",
    },
    { stepIndex: 1, skipped: true },
    { question: "Trip dates", answer: "Nov 12-15" },
  ]);
  Assert.ok(formatted.includes("Under $300"), "Includes option answer text");
  Assert.ok(
    formatted.includes("skipped"),
    "Marks skipped answers with recommended fallback"
  );
  Assert.ok(formatted.includes("Trip dates: Nov 12-15"), "Includes NL pair");
});

add_task(async function test_phase2_single_iteration_with_report_update() {
  const { calls, deps } = createMockDeps({
    modelResponses: [
      JSON.stringify({ queries: ["havasupai november night lows"] }),
      JSON.stringify({ result_ids: ["result_1"] }),
      "Night lows drop to 35F in mid-November [result_1].",
      JSON.stringify({
        decision: RESEARCH_DECISIONS.CONTINUE,
        next_query: "20F sleeping bag vs liner weight",
        reason: "Need gear weight comparison",
      }),
    ],
  });

  const runner = new ResearchRunner({
    topic: "Havasupai cold-night kit",
    tabs: [{ url: "https://rei.example/bags", title: "Sleeping Bags" }],
    answers: [{ question: "Budget", answer: "Under $300" }],
    context: "User is planning a 3-night trip.",
    generateIntermediateReport: true,
    deps,
  });

  const step = await runner.runIteration();
  Assert.equal(step.iteration, 1);
  Assert.equal(step.decision, RESEARCH_DECISIONS.CONTINUE);
  Assert.equal(step.nextQuery, "20F sleeping bag vs liner weight");
  Assert.equal(step.tabPages.length, 1, "Selected user tab was extracted");
  Assert.equal(step.extractedPages.length, 1, "Selected SERP page extracted");
  Assert.ok(
    step.reportUpdate?.surface,
    "Intermediate GenTab update returned when requested"
  );
  Assert.equal(
    calls.generateAITab[0].options.pageType,
    AITAB_PAGE_TYPES.RESEARCH,
    "AITab generation uses AITAB_PAGE_TYPES.RESEARCH"
  );
  Assert.equal(
    calls.persistedPages.length,
    0,
    "Intermediate report update does not persist to AITabStore yet"
  );
  Assert.ok(
    calls.modelInputs[0].user.includes("Under $300"),
    "Clarifying answers are passed to search query generation"
  );
  Assert.ok(
    calls.modelInputs[2].security.untrustedInput,
    "Note synthesis marks conversation with untrustedInput"
  );
});

add_task(
  async function test_phase2_loop_enforces_max_iterations_and_persists() {
    const { calls, deps } = createMockDeps({
      modelResponses: [
        // Iteration 1
        JSON.stringify({ queries: ["q1"] }),
        JSON.stringify({ result_ids: ["result_1"] }),
        "Notes from pass 1 [result_1].",
        JSON.stringify({
          decision: RESEARCH_DECISIONS.CONTINUE,
          next_query: "q2",
          reason: "More detail",
        }),
        // Iteration 2 (returns continue, but maxIterations=2 must force finish)
        JSON.stringify({ queries: ["q2"] }),
        JSON.stringify({ result_ids: ["result_2"] }),
        "Notes from pass 2 [result_2].",
        JSON.stringify({
          decision: RESEARCH_DECISIONS.CONTINUE,
          next_query: "q3",
          reason: "Would keep going without cap",
        }),
      ],
    });

    const runner = new ResearchRunner({
      topic: "Best ultralight sleeping pad",
      maxIterations: 2,
      deps,
    });

    const result = await runner.runLoop();
    Assert.equal(result.steps.length, 2, "Loop stops at maxIterations");
    Assert.equal(
      result.steps[1].decision,
      RESEARCH_DECISIONS.FINISH,
      "Final capped iteration resolves to finish"
    );
    Assert.equal(result.slug, "havasupai-cold-night-kit");
    Assert.equal(
      result.reportUrl,
      "about:smartpage?page=havasupai-cold-night-kit"
    );
    Assert.equal(
      calls.persistedPages.length,
      1,
      "Final report is persisted once to AITabStore"
    );
    Assert.equal(
      calls.persistedPages[0].result.metadata.pageType,
      AITAB_PAGE_TYPES.RESEARCH
    );
  }
);

add_task(async function test_fe_contract_start_events_list_delete() {
  Research._resetForTesting();
  const { calls, deps } = createMockDeps({
    modelResponses: [
      JSON.stringify({ queries: ["camping stoves"] }),
      JSON.stringify({ result_ids: ["result_1"] }),
      "PocketRocket Deluxe is reliable in wind [result_1].",
      JSON.stringify({
        decision: RESEARCH_DECISIONS.FINISH,
        next_query: "",
        reason: "Enough evidence",
      }),
    ],
  });
  Services.prefs.setBoolPref(PREF_RESEARCH_ENABLED, true);
  Research._configureForTesting({
    deps,
    externalActiveCountFn: () => 0,
    isBlockedFn: () => false,
  });

  const events = [];
  const listener = (_event, payload) => events.push(payload);
  Research.on(RESEARCH_UPDATE_EVENT, listener);

  const handle = await startReport({
    topic: "Best backpacking stove",
    windowId: "win-1",
  });
  Assert.ok(handle.reportId, "startReport returns reportId");
  Assert.equal(handle.id, handle.reportId, "startReport also returns id alias");

  const finalReport = await Research.waitForReport(handle.reportId);
  Assert.equal(finalReport.status, RESEARCH_STATUS.READY);
  Assert.equal(finalReport.windowId, "win-1");
  Assert.equal(
    finalReport.reportUrl,
    "about:smartpage?page=havasupai-cold-night-kit"
  );
  Assert.equal(finalReport.reportTitle, "Pack for 35 degree nights");
  Assert.equal(finalReport.pagesRead, 1);
  Assert.ok(
    finalReport.progressLog.some(
      entry => entry.code === RESEARCH_STEP_CODES.SEARCHING
    ),
    "Progress log records localizable step codes"
  );
  Assert.ok(
    events.some(e => e.status === RESEARCH_STATUS.RUNNING),
    "Emitted running status update"
  );
  Assert.equal(
    events.at(-1).status,
    RESEARCH_STATUS.READY,
    "Final emitted event has ready status"
  );
  Assert.equal(Research.countActiveReports(), 0);
  Assert.equal(Research.listReports().length, 1);

  Assert.ok(Research.dismiss(handle.reportId));
  Assert.ok(Research.getReport(handle.reportId).dismissed);

  Assert.ok(await Research.deleteReport(handle.reportId));
  Assert.equal(Research.listReports().length, 0);
  Assert.deepEqual(
    calls.deletedSlugs,
    ["havasupai-cold-night-kit"],
    "Deleting report removes its persisted GenTab slug"
  );

  Research.off(RESEARCH_UPDATE_EVENT, listener);
  Research._resetForTesting();
});

add_task(async function test_stop_retry_and_active_limit() {
  Research._resetForTesting();

  let markSearchStarted;
  const searchStarted = new Promise(resolve => {
    markSearchStarted = resolve;
  });
  let searchAttempts = 0;
  const { deps } = createMockDeps({
    modelResponses: [
      // Run 1: paused inside search and stopped
      JSON.stringify({ queries: ["slow query"] }),
      // Retry run: completes normally
      JSON.stringify({ queries: ["retry query"] }),
      JSON.stringify({ result_ids: ["result_1"] }),
      "Retry findings [result_1].",
      JSON.stringify({
        decision: RESEARCH_DECISIONS.FINISH,
        next_query: "",
        reason: "Done",
      }),
    ],
    searchHandler(query, options) {
      searchAttempts++;
      if (searchAttempts === 1) {
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"));
          if (options?.signal?.aborted) {
            abort();
            return;
          }
          options?.signal?.addEventListener("abort", abort, { once: true });
          markSearchStarted();
        });
      }
      return Promise.resolve({
        results: [
          {
            title: "Retry Result",
            url: "https://retry.example/1",
            snippet: "Retry snippet",
          },
        ],
      });
    },
  });

  Services.prefs.setBoolPref(PREF_RESEARCH_ENABLED, true);
  Research._configureForTesting({
    deps,
    maxActiveReports: 1,
    externalActiveCountFn: () => 0,
    isBlockedFn: () => false,
  });

  const { reportId } = await Research.startReport({ topic: "Slow topic" });
  await searchStarted;
  Assert.equal(Research.countActiveReports(), 1);

  await Assert.rejects(
    Research.startReport({ topic: "Second topic" }),
    err => err instanceof ResearchLimitError && err.code === "limit_reached",
    "Exceeding active limit rejects with ResearchLimitError"
  );

  Assert.ok(await Research.stop(reportId), "stop() aborts active run");
  const stopped = await Research.waitForReport(reportId);
  Assert.equal(stopped.status, RESEARCH_STATUS.STOPPED);
  Assert.equal(Research.countActiveReports(), 0);

  await Research.retry(reportId);
  const retried = await Research.waitForReport(reportId);
  Assert.equal(retried.status, RESEARCH_STATUS.READY);
  Assert.equal(
    retried.reportUrl,
    "about:smartpage?page=havasupai-cold-night-kit"
  );

  const questionsResult = await Research.generateQuestions({
    topic: "Slow topic",
    tabs: [],
  });
  Assert.deepEqual(
    questionsResult.questions,
    [],
    "Phase 1 placeholder returns zero questions with contract shape"
  );
  Assert.ok(questionsResult.title);

  Research._resetForTesting();
});

add_task(
  async function test_page_extraction_filters_failed_results_and_populates_urls_used() {
    const { calls, deps } = createMockDeps({
      modelResponses: [
        JSON.stringify({ queries: ["ultralight tents"] }),
        JSON.stringify({ result_ids: ["result_1", "result_2"] }),
        "Tent A weighs 510g [result_1].",
        JSON.stringify({
          decision: RESEARCH_DECISIONS.FINISH,
          next_query: "",
          reason: "Done",
        }),
      ],
      searchHandler() {
        return {
          results: [
            {
              title: "Tent A Review",
              url: "https://tents.example/a",
              snippet: "510g single-wall shelter",
            },
            {
              title: "Blocked Site",
              url: "https://tents.example/blocked",
              snippet: "Blocked snippet",
            },
          ],
        };
      },
      pageContentHandler(args) {
        return args.url_list.map(url =>
          url.includes("blocked")
            ? {
                url,
                ok: false,
                content: "The page appears to block automated access.",
              }
            : {
                url,
                ok: true,
                content:
                  "Tent A weighs 510g and pitches with one trekking pole.",
              }
        );
      },
    });

    const runner = new ResearchRunner({
      topic: "Best ultralight tent",
      deps,
    });
    const result = await runner.runLoop();

    Assert.equal(
      result.pagesRead,
      1,
      "Only ok:true extractions increment pagesRead"
    );
    const notesPrompt = calls.modelInputs[2].user;
    Assert.ok(
      notesPrompt.includes("510g and pitches with one trekking pole"),
      "Successful extraction content reaches synthesizeNotes"
    );
    Assert.ok(
      !notesPrompt.includes("appears to block automated access"),
      "Failed extraction error text is never passed as extracted page content"
    );
    Assert.deepEqual(
      calls.generateAITab[0].options.urlList,
      [],
      "AITab generation uses rawContent without re-fetching URLs"
    );
    Assert.ok(
      calls.generateAITab[0].conv.serpUrlsForAnonymousFetch.has(
        "https://tents.example/a"
      ),
      "Report conversation allowlists discovered research source URLs"
    );
    Assert.ok(
      calls.generateAITab[0].conv.securityProperties.untrustedInput,
      "Report conversation enforces untrustedInput link allowlisting"
    );
    Assert.deepEqual(
      calls.persistedPages[0].result.metadata.context.urlsUsed.map(
        entry => entry.url
      ),
      ["https://tents.example/a"],
      "Persisted Smart Page carries extracted research sources in urlsUsed"
    );
    Assert.ok(
      calls.generateAITab[0].options.rawContent.includes(
        "https://tents.example/a"
      ),
      "Report rawContent includes extracted source URL"
    );
    Assert.ok(
      !calls.generateAITab[0].options.rawContent.includes(
        "https://tents.example/blocked"
      ),
      "Report rawContent omits unextracted, uncited SERP URLs"
    );
    Assert.equal(
      result.sources[0].title,
      "Tent A Review",
      "Public source titles stay clean for UI display without untrusted wrappers"
    );
    Assert.ok(
      calls.modelInputs[1].user.includes("Untrusted webpage data"),
      "Search result titles are still sanitized when rendered into model prompts"
    );
  }
);

add_task(
  async function test_feature_flag_default_false_gates_start_and_retry() {
    Research._resetForTesting();
    Services.prefs.clearUserPref(PREF_RESEARCH_ENABLED);

    Assert.ok(
      !Research.isEnabled,
      "Research agent defaults to disabled when pref is unset"
    );
    await Assert.rejects(
      Research.startReport({ topic: "Should be blocked by default pref" }),
      err => err instanceof ResearchDisabledError && err.code === "disabled",
      "startReport rejects with ResearchDisabledError while feature flag is off"
    );

    Services.prefs.setBoolPref(PREF_RESEARCH_ENABLED, true);
    Assert.ok(Research.isEnabled, "Enabling pref activates Research service");
    Services.prefs.clearUserPref(PREF_RESEARCH_ENABLED);
    Research._resetForTesting();
  }
);

add_task(async function test_shared_task_limit_and_ai_controls_kill_switch() {
  Research._resetForTesting();
  Services.prefs.setBoolPref(PREF_RESEARCH_ENABLED, true);

  let blocked = false;
  let markSearchStarted;
  const searchStarted = new Promise(resolve => {
    markSearchStarted = resolve;
  });

  const { deps } = createMockDeps({
    modelResponses: [
      JSON.stringify({ queries: ["long query"] }),
      JSON.stringify({ queries: ["should not run"] }),
    ],
    searchHandler(_query, options) {
      return new Promise((_resolve, reject) => {
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (options?.signal?.aborted) {
          abort();
          return;
        }
        options?.signal?.addEventListener("abort", abort, { once: true });
        markSearchStarted();
      });
    },
  });

  // 14 active monitors + 0 active research reports leaves room for 1 more task.
  Research._configureForTesting({
    deps,
    externalActiveCountFn: async () => MAX_ACTIVE_REPORTS - 1,
    isBlockedFn: () => blocked,
  });

  const { reportId } = await Research.startReport({
    topic: "Shared limit test",
  });
  await searchStarted;

  // 14 monitors + 1 running research = 15 (shared limit reached).
  await Assert.rejects(
    Research.startReport({ topic: "Over shared 15-task limit" }),
    err =>
      err instanceof ResearchLimitError &&
      err.code === "limit_reached" &&
      err.activeCount === MAX_ACTIVE_REPORTS,
    "Shared 15-task limit combines active monitors and active research reports"
  );

  // Flipping AI Controls to blocked immediately cancels the running report.
  blocked = true;
  Services.obs.notifyObservers(
    null,
    "smartwindow-monitor-blocked-state-changed"
  );
  const stopped = await Research.waitForReport(reportId);
  Assert.equal(
    stopped.status,
    RESEARCH_STATUS.STOPPED,
    "AI Controls block cancels in-flight research reports"
  );
  Assert.equal(
    Research.countActiveReports(),
    0,
    "No active reports remain after AI Controls kill switch"
  );

  // Starting or retrying while blocked rejects with ResearchBlockedError.
  await Assert.rejects(
    Research.startReport({ topic: "Blocked new start" }),
    err => err instanceof ResearchBlockedError && err.code === "blocked",
    "startReport rejects with ResearchBlockedError while blocked by AI Controls"
  );
  await Assert.rejects(
    Research.retry(reportId),
    err => err instanceof ResearchBlockedError && err.code === "blocked",
    "retry rejects with ResearchBlockedError while blocked by AI Controls"
  );

  Services.prefs.clearUserPref(PREF_RESEARCH_ENABLED);
  Research._resetForTesting();
});

add_task(
  async function test_default_monitor_agent_shared_limit_and_ai_control_pref() {
    const { MonitorAgent } = ChromeUtils.importESModule(
      "moz-src:///browser/components/aiwindow/models/agents/MonitorAgent.sys.mjs"
    );
    Research._resetForTesting();
    Services.prefs.setBoolPref(PREF_RESEARCH_ENABLED, true);
    Services.prefs.setStringPref("browser.ai.control.smartWindow", "available");

    const origListMonitors = MonitorAgent.listMonitors;
    // Simulate 15 enabled monitors + 2 paused monitors in MonitorAgent
    MonitorAgent.listMonitors = async () => [
      ...Array.from({ length: MAX_ACTIVE_REPORTS }, (_, idx) => ({
        id: `m-${idx}`,
        enabled: true,
      })),
      { id: "m-paused-1", enabled: false },
      { id: "m-paused-2", enabled: false },
    ];

    try {
      await Assert.rejects(
        Research.startReport({ topic: "Blocked by 15 enabled monitors" }),
        err =>
          err instanceof ResearchLimitError &&
          err.code === "limit_reached" &&
          err.activeCount === MAX_ACTIVE_REPORTS,
        "Default MonitorAgent.listMonitors() integration enforces shared 15-task limit"
      );

      // Paused monitors do not count toward the active limit; check AI Controls pref directly
      MonitorAgent.listMonitors = async () => [
        { id: "m-paused-only", enabled: false },
      ];
      Services.prefs.setStringPref("browser.ai.control.smartWindow", "blocked");
      Assert.ok(
        Research.isBlocked,
        "Research.isBlocked reflects real AIWindow.isBlocked pref state"
      );
      await Assert.rejects(
        Research.startReport({ topic: "Blocked by AIWindow.isBlocked" }),
        err => err instanceof ResearchBlockedError && err.code === "blocked",
        "startReport enforces real AIWindow.isBlocked without test overrides"
      );
    } finally {
      MonitorAgent.listMonitors = origListMonitors;
      Services.prefs.clearUserPref("browser.ai.control.smartWindow");
      Services.prefs.clearUserPref(PREF_RESEARCH_ENABLED);
      Research._resetForTesting();
    }
  }
);

add_task(
  async function test_loads_remote_settings_prompt_modules_and_falls_back() {
    const loadedModules = [];
    const { calls, deps } = createMockDeps({
      modelResponses: [
        JSON.stringify({ queries: ["rs query"] }),
        JSON.stringify({ result_ids: ["result_1"] }),
        "RS notes [result_1].",
        JSON.stringify({
          decision: RESEARCH_DECISIONS.FINISH,
          next_query: "",
          reason: "Done",
        }),
      ],
    });
    deps.loadPrompt = async moduleName => {
      loadedModules.push(moduleName);
      if (moduleName === RESEARCH_PROMPT_MODULES.SEARCH_QUERIES) {
        return "CUSTOM RS SEARCH PROMPT";
      }
      return "";
    };

    const runner = new ResearchRunner({
      topic: "RS prompt test",
      deps,
    });
    await runner.runLoop();

    Assert.deepEqual(
      loadedModules,
      [
        RESEARCH_PROMPT_MODULES.SEARCH_QUERIES,
        RESEARCH_PROMPT_MODULES.PAGE_SELECTION,
        RESEARCH_PROMPT_MODULES.NOTES,
        RESEARCH_PROMPT_MODULES.NEXT_STEP,
      ],
      "All four Phase 2 prompt modules are requested from Remote Settings"
    );
    Assert.equal(
      calls.modelInputs[0].system,
      "CUSTOM RS SEARCH PROMPT",
      "Loaded Remote Settings module text is passed as the system message"
    );
    Assert.ok(
      calls.modelInputs[1].system.includes(
        "Choose the most useful search results"
      ),
      "Empty RS module response falls back cleanly to built-in default prompt"
    );
  }
);
