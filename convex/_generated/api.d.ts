/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as adminAuth from "../adminAuth.js";
import type * as auth from "../auth.js";
import type * as betting from "../betting.js";
import type * as bettingSync from "../bettingSync.js";
import type * as crons from "../crons.js";
import type * as eventPack from "../eventPack.js";
import type * as events from "../events.js";
import type * as formFormat from "../formFormat.js";
import type * as forms from "../forms.js";
import type * as guests from "../guests.js";
import type * as http from "../http.js";
import type * as kanban from "../kanban.js";
import type * as kanbanOrder from "../kanbanOrder.js";
import type * as matchSchedule from "../matchSchedule.js";
import type * as pitScouting from "../pitScouting.js";
import type * as roster from "../roster.js";
import type * as schedules from "../schedules.js";
import type * as tba from "../tba.js";
import type * as users from "../users.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  adminAuth: typeof adminAuth;
  auth: typeof auth;
  betting: typeof betting;
  bettingSync: typeof bettingSync;
  crons: typeof crons;
  eventPack: typeof eventPack;
  events: typeof events;
  formFormat: typeof formFormat;
  forms: typeof forms;
  guests: typeof guests;
  http: typeof http;
  kanban: typeof kanban;
  kanbanOrder: typeof kanbanOrder;
  matchSchedule: typeof matchSchedule;
  pitScouting: typeof pitScouting;
  roster: typeof roster;
  schedules: typeof schedules;
  tba: typeof tba;
  users: typeof users;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
