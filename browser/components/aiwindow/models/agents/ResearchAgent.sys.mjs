/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  Research,
  RESEARCH_STATUS,
  RESEARCH_STEP_CODES,
  RESEARCH_UPDATE_EVENT,
} from "moz-src:///browser/components/aiwindow/models/agents/Research.sys.mjs";

const PHASE_LABELS = {
  [RESEARCH_STEP_CODES.READING_TABS]: "Reading open tab",
  [RESEARCH_STEP_CODES.GENERATING_QUERIES]: "Planning web search queries",
  [RESEARCH_STEP_CODES.SEARCHING]: "Searching the web",
  [RESEARCH_STEP_CODES.SELECTING_PAGES]: "Selecting best sources to read",
  [RESEARCH_STEP_CODES.READING_PAGES]: "Reading selected web pages",
  [RESEARCH_STEP_CODES.SYNTHESIZING_NOTES]: "Synthesizing research notes",
  [RESEARCH_STEP_CODES.PLANNING_NEXT_STEP]: "Deciding whether to dig deeper",
  [RESEARCH_STEP_CODES.FINALIZING_REPORT]: "Building Smart Page report",
  [RESEARCH_STEP_CODES.COMPLETED]: "Report ready",
  [RESEARCH_STEP_CODES.STOPPED]: "Stopped",
  [RESEARCH_STEP_CODES.FAILED]: "Failed",
};

function formatProgressMarkdown(record) {
  const label = PHASE_LABELS[record.phase] || record.phase;
  const elapsed = ((record.durationMs || 0) / 1000).toFixed(1);
  const lines = [
    `**Researching:** ${record.topic}`,
    "",
    `- **Status:** ${label} (${elapsed}s)`,
    `- **Pages read:** ${record.pagesRead} · **Sources discovered:** ${record.sources.length}`,
  ];
  const lastSearch = [...(record.progressLog || [])]
    .reverse()
    .find(e => e.code === RESEARCH_STEP_CODES.SEARCHING && e.data?.queries?.length);
  if (lastSearch) {
    lines.push(
      `- **Latest queries:** ${lastSearch.data.queries.map(q => `\`${q}\``).join(" · ")}`
    );
  }
  if (record.status === RESEARCH_STATUS.READY) {
    lines.push("");
    lines.push(
      `**Smart Page ready:** [${record.reportTitle || record.slug}](${record.reportUrl})`
    );
  } else if (record.status === RESEARCH_STATUS.FAILED) {
    lines.push("");
    lines.push(`**Error:** ${record.error || "Unknown error"}`);
  }
  return lines.join("\n");
}

/**
 * Preview bridge connecting Nick's /research command (D348384) to the Phase 2
 * Research.sys.mjs runtime (D347536).
 */
export const ResearchAgent = {
  async startResearch({ query, conversation, window }) {
    const topic = String(query || "").trim();
    if (!topic) {
      if (conversation) {
        const msg = conversation.addAssistantMessage(
          "text",
          "Please include a topic after `/research`, e.g. `/research best ultralight rain tents under $400`."
        );
        conversation.emit("chat-conversation:message-update", msg);
      }
      return;
    }

    const win =
      window || Services.wm.getMostRecentWindow("navigator:browser");
    const tabs = [];
    const activeUrl = win?.gBrowser?.selectedBrowser?.currentURI?.spec || "";
    if (/^https?:\/\//i.test(activeUrl)) {
      tabs.push({
        url: activeUrl,
        title: win.gBrowser.selectedTab?.label || activeUrl,
      });
    }

    let statusMsg = null;
    if (conversation) {
      statusMsg = conversation.addAssistantMessage(
        "text",
        `**Researching:** ${topic}\n\n- **Status:** Starting Phase 2 research loop...` +
          (tabs.length ? `\n- **Selected tab:** ${tabs[0].title}` : "")
      );
      conversation.emit("chat-conversation:message-update", statusMsg);
    }

    let reportId = null;
    const onUpdate = (_event, record) => {
      if (record.reportId !== reportId) {
        return;
      }
      if (conversation && statusMsg) {
        statusMsg.content.body = formatProgressMarkdown(record);
        conversation.emit("chat-conversation:message-update", statusMsg);
      }
      if (
        record.status === RESEARCH_STATUS.READY ||
        record.status === RESEARCH_STATUS.FAILED ||
        record.status === RESEARCH_STATUS.STOPPED
      ) {
        Research.off(RESEARCH_UPDATE_EVENT, onUpdate);
        if (record.status === RESEARCH_STATUS.READY && record.reportUrl && win?.gBrowser) {
          win.gBrowser.selectedTab = win.gBrowser.addTrustedTab(
            record.reportUrl,
            { inBackground: false }
          );
        }
      }
    };

    Research.on(RESEARCH_UPDATE_EVENT, onUpdate);
    const handle = await Research.startReport({
      topic,
      tabs,
      conversation,
      maxIterations: 2,
    });
    reportId = handle.reportId;
    return handle;
  },
};
