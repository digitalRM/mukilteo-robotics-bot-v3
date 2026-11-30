import {
  InteractionType,
  InteractionResponseType,
  verifyKey,
  MessageComponentTypes,
  ButtonStyleTypes,
} from "discord-interactions";

// RobotEvents moved to events.vex.com in May 2026; the old host returns 404.
const EVENTS_SITE = "https://events.vex.com";
const EVENTS_API = `${EVENTS_SITE}/api/v2`;

// Club numbers stay the same every season; the letter suffixes (44244N, 44244D, ...)
// change year to year, so the actual teams are looked up on RobotEvents.
// Override with the TEAM_PREFIXES var in wrangler.toml (comma-separated).
const DEFAULT_TEAM_PREFIXES = ["44244", "44344"];
const TEAM_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const TEAM_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// Discord allows 5 rows of 5 buttons; one slot is reserved for "Show All".
const MAX_TEAM_BUTTONS = 24;

let teamCache = { key: null, teams: null, fetchedAt: 0 };

function getTeamPrefixes(env) {
  const raw = env.TEAM_PREFIXES;
  if (!raw) return DEFAULT_TEAM_PREFIXES;
  const prefixes = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return prefixes.length > 0 ? prefixes : DEFAULT_TEAM_PREFIXES;
}

async function fetchRobotEvents(url, token) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    redirect: "manual",
  });

  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? " (ROBOT_EVENTS_TOKEN rejected; create a new one at events.vex.com/api/v2)"
        : "";
    console.error(`Failed to fetch from ${url}: ${response.status}${hint}`);
    return null;
  }
  try {
    return await response.json();
  } catch {
    console.error(`Non-JSON response from ${url}`);
    return null;
  }
}

function compareTeamNumbers(a, b) {
  return a.number.localeCompare(b.number, "en", { numeric: true });
}

async function queryTeams(numbers, token, registeredOnly) {
  const params = new URLSearchParams();
  numbers.forEach((n) => params.append("number[]", n));
  params.append("program[]", "1");
  params.append("myTeams", "false");
  params.append("per_page", "250");
  if (registeredOnly) params.append("registered", "true");

  const data = await fetchRobotEvents(
    `${EVENTS_API}/teams?${params}`,
    token
  );
  if (!data?.data) return null;
  return data.data.map((t) => ({ number: t.number, id: t.id }));
}

// Finds every team under the club prefixes (e.g. 44244A–44244Z) on RobotEvents,
// preferring teams registered for the current season.
async function getTeams(env) {
  const prefixes = getTeamPrefixes(env);
  const cacheKey = prefixes.join(",");
  if (
    teamCache.key === cacheKey &&
    teamCache.teams &&
    Date.now() - teamCache.fetchedAt < TEAM_CACHE_TTL_MS
  ) {
    return teamCache.teams;
  }

  const candidates = prefixes.flatMap((p) => TEAM_LETTERS.map((l) => p + l));
  const token = env.ROBOT_EVENTS_TOKEN;

  let teams = await queryTeams(candidates, token, true);
  // Between seasons nobody may be registered yet; fall back to every team on file.
  if (teams && teams.length === 0) {
    teams = await queryTeams(candidates, token, false);
  }
  if (!teams) {
    console.error("Could not look up teams on RobotEvents");
    return teamCache.teams || [];
  }

  teams.sort(compareTeamNumbers);
  if (teams.length > MAX_TEAM_BUTTONS) {
    console.warn(
      `Found ${teams.length} teams; only the first ${MAX_TEAM_BUTTONS} get buttons`
    );
  }

  if (teams.length > 0) {
    teamCache = { key: cacheKey, teams, fetchedAt: Date.now() };
  }
  return teams;
}

function getTimestampWithTime(dateString, targetHourLocal) {
  const d = new Date(dateString);
  d.setUTCHours(0, 0, 0, 0);
  const utcHour = targetHourLocal + 8;

  d.setUTCHours(utcHour, 0, 0, 0);

  return Math.floor(d.getTime() / 1000);
}

function buildEmbed(events, teamFilter = null) {
  const displayEvents = teamFilter
    ? events.filter((e) => e.teams.includes(teamFilter))
    : events;

  displayEvents.sort((a, b) => {
    const nextA = a.upcoming_dates[0]
      ? new Date(a.upcoming_dates[0])
      : new Date(a.start);
    const nextB = b.upcoming_dates[0]
      ? new Date(b.upcoming_dates[0])
      : new Date(b.start);
    return nextA - nextB;
  });

  if (displayEvents.length === 0) {
    return {
      title: "Upcoming Competitions",
      description: teamFilter
        ? `No upcoming competitions found for team **${teamFilter}**.`
        : "No upcoming competitions found.",
      color: 0xff0000,
    };
  }

  const fields = displayEvents.slice(0, 10).map((e) => {
    const teamsString = e.teams
      .map((t) => (teamFilter === t ? `__**${t}**__` : t))
      .join(", ");

    let dateString = "";
    if (e.is_league && e.upcoming_dates.length > 0) {
      const ts = getTimestampWithTime(e.upcoming_dates[0], 15);
      const remaining = e.upcoming_dates.length - 1;
      const moreText = remaining > 0 ? `\n(+ ${remaining} more sessions)` : "";

      dateString = `**Next Session:** <t:${ts}:D> (<t:${ts}:R>)${moreText}`;
    } else {
      const ts = getTimestampWithTime(e.start, 7);
      dateString = `🗓️ <t:${ts}:D> (<t:${ts}:R>)`;
    }

    const eventUrl = `${EVENTS_SITE}/robot-competitions/vex-robotics-competition/${e.sku}.html`;

    return {
      name: e.name.length > 61 ? "\n" + e.name.slice(0, 61) : "\n" + e.name,
      value: `\n📍 ${
        e.location?.venue || "Unknown"
      }\n${dateString}\n🤖 **Teams:** ${teamsString}\n[View on RobotEvents](${eventUrl})\n\n-----------------------------------------------------\n‎ `,
      inline: false,
    };
  });

  return {
    title: teamFilter
      ? `Competitions for ${teamFilter}`
      : "Upcoming Competitions",
    description:
      "Here are the upcoming events for Mukilteo Robotics.\n\n -----------------------------------------------------",
    color: 0x0099ff,
    fields: fields,
    footer: { text: "Mukilteo Robotics" },
  };
}

function buildButtons(teamNumbers, selectedTeam = null) {
  const buttons = teamNumbers.slice(0, MAX_TEAM_BUTTONS).map((team) => ({
    type: MessageComponentTypes.BUTTON,
    custom_id: `filter_${team}`,
    style:
      selectedTeam === team
        ? ButtonStyleTypes.SUCCESS
        : ButtonStyleTypes.PRIMARY,
    label: team,
  }));

  buttons.push({
    type: MessageComponentTypes.BUTTON,
    custom_id: "filter_all",
    style: ButtonStyleTypes.SECONDARY,
    label: "Show All",
  });

  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) {
    rows.push({
      type: MessageComponentTypes.ACTION_ROW,
      components: buttons.slice(i, i + 5),
    });
  }
  return rows;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "POST") {
      const signature = request.headers.get("x-signature-ed25519");
      const timestamp = request.headers.get("x-signature-timestamp");
      const body = await request.text();

      if (!env.DISCORD_PUBLIC_KEY) {
        return new Response("Internal Server Error: Missing Public Key", {
          status: 500,
        });
      }

      const isValidRequest = await verifyKey(
        body,
        signature,
        timestamp,
        env.DISCORD_PUBLIC_KEY
      );

      if (!isValidRequest) {
        return new Response("Bad request signature", { status: 401 });
      }

      const interaction = JSON.parse(body);

      if (interaction.type === InteractionType.PING) {
        return new Response(
          JSON.stringify({ type: InteractionResponseType.PONG }),
          { headers: { "Content-Type": "application/json" } }
        );
      }

      const fetchAllData = async (validTeamInfos) => {
        if (!env.ROBOT_EVENTS_TOKEN || validTeamInfos.length === 0) return [];

        const seasonStart = new Date();
        seasonStart.setMonth(seasonStart.getMonth() - 5);
        const startStr = seasonStart.toISOString().split("T")[0];

        const eventPromises = validTeamInfos.map((info) => {
          const url = `${EVENTS_API}/events?team[]=${info.id}&start=${startStr}&per_page=50`;
          return fetchRobotEvents(url, env.ROBOT_EVENTS_TOKEN).then((data) => ({
            team: info.number,
            events: data?.data || [],
          }));
        });

        const results = await Promise.all(eventPromises);

        const eventMap = new Map();
        const today = new Date();
        const yesterday = new Date(today.getTime() - 86400000);

        results.forEach(({ team, events }) => {
          events.forEach((event) => {
            const eventEnd = new Date(event.end);
            if (eventEnd < yesterday) return;

            if (!eventMap.has(event.id)) {
              let upcomingDates = [];
              let isLeague = false;

              const locationKeys = event.locations
                ? Object.keys(event.locations)
                : [];

              if (locationKeys.length > 1) {
                isLeague = true;
                const dates = locationKeys
                  .map((dStr) => new Date(dStr))
                  .filter((d) => d >= yesterday)
                  .sort((a, b) => a - b);

                if (dates.length > 0) {
                  upcomingDates = dates.map((d) => d.toISOString());
                }
              } else if (locationKeys.length === 1) {
                const start = new Date(event.start);
                const end = new Date(event.end);
                const durationDays = (end - start) / (1000 * 60 * 60 * 24);

                if (durationDays > 4) {
                  isLeague = true;
                  const d = new Date(locationKeys[0]);
                  if (d >= yesterday) {
                    upcomingDates = [d.toISOString()];
                  }
                } else {
                  isLeague = false;
                  upcomingDates = [event.start];
                }
              } else {
                const start = new Date(event.start);
                const end = new Date(event.end);
                const durationDays = (end - start) / (1000 * 60 * 60 * 24);

                if (durationDays > 4) {
                  isLeague = true;
                }
                upcomingDates = [event.start];
              }

              eventMap.set(event.id, {
                ...event,
                teams: [],
                is_league: isLeague,
                upcoming_dates: upcomingDates,
              });
            }

            const existing = eventMap.get(event.id);
            if (!existing.teams.includes(team)) {
              existing.teams.push(team);
            }
          });
        });

        return Array.from(eventMap.values());
      };

      const loadTeamsAndEvents = async () => {
        const teams = env.ROBOT_EVENTS_TOKEN ? await getTeams(env) : [];
        const events = await fetchAllData(teams);
        return { teamNumbers: teams.map((t) => t.number), events };
      };

      if (interaction.type === InteractionType.APPLICATION_COMMAND) {
        const { name } = interaction.data;

        if (name === "competitions") {
          const { teamNumbers, events } = await loadTeamsAndEvents();
          const embed = buildEmbed(events, null);
          const components = buildButtons(teamNumbers, null);

          return new Response(
            JSON.stringify({
              type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                embeds: [embed],
                components: components,
              },
            }),
            { headers: { "Content-Type": "application/json" } }
          );
        }
      }

      if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
        const customId = interaction.data.custom_id;

        if (customId.startsWith("filter_")) {
          const teamFilter =
            customId === "filter_all" ? null : customId.replace("filter_", "");

          const { teamNumbers, events } = await loadTeamsAndEvents();
          const embed = buildEmbed(events, teamFilter);
          const components = buildButtons(teamNumbers, teamFilter);

          return new Response(
            JSON.stringify({
              type: InteractionResponseType.UPDATE_MESSAGE,
              data: {
                embeds: [embed],
                components: components,
              },
            }),
            { headers: { "Content-Type": "application/json" } }
          );
        }
      }

      return new Response(JSON.stringify({ error: "Unknown Type" }), {
        status: 400,
      });
    }

    return new Response("Method Not Allowed", { status: 405 });
  },
};
