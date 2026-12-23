import type { Simplify } from "type-fest";
import {
  type Actor,
  createActor,
  type SnapshotFrom,
  type Subscription,
} from "xstate";
import { initializeMachine, type MachineType } from "./machine";
import type { User } from "./machine/context";
import { type Events, VotingEvents } from "./machine/events";
import { VotingStates } from "./machine/states";

type ModeratorUser = Simplify<{ moderator: true }>;
type NonModeratorUser = Simplify<{ moderator: false }>;

type IdleModeratorEvents = {
  startSession: () => void;
};

type IdleUserEvents = {};

type PoolModeratorEvents = {
  vote: (vote: string) => void;
  endSession: () => void;
};

type PoolUserEvents = {
  vote: (vote: string) => void;
};

type SharedMachineStates = {
  roomId: string;
  currentUser: User;
  moderatorEmpty: boolean;
  users: User[];
  votes: Record<string, string>;
};

type IdleMachineStates = Simplify<
  {
    state: VotingStates.Idle | VotingStates.PoolResult;
  } & SharedMachineStates
>;

type PoolMachineStates = Simplify<
  {
    state: VotingStates.Pool | VotingStates.PoolVote;
  } & SharedMachineStates
>;

type IdleResultsModeratorState = Simplify<
  IdleMachineStates & ModeratorUser & IdleModeratorEvents
>;
type IdleResultsNonModeratorState = Simplify<
  IdleMachineStates & NonModeratorUser & IdleUserEvents
>;
type PoolModeratorState = Simplify<
  PoolMachineStates & ModeratorUser & PoolModeratorEvents
>;
type PoolNonModeratorState = Simplify<
  PoolMachineStates & NonModeratorUser & PoolUserEvents
>;

export type AnyIdleResultState =
  | IdleResultsModeratorState
  | IdleResultsNonModeratorState;
export type AnyPoolState = PoolModeratorState | PoolNonModeratorState;
export type AnyCoreState = AnyIdleResultState | AnyPoolState;

export type CoreClientState =
  | IdleResultsModeratorState
  | IdleResultsNonModeratorState
  | PoolModeratorState
  | PoolNonModeratorState;

export type { User };

type tapUserEventsFn = (events: Events) => void;

/**
 * A ModeratorSync is the only thing that moves a late joiner out of Idle, and
 * the transport can lose it without noticing (a send made while the data
 * channel is opening has been seen to vanish, and a sync that outruns the
 * joiner's roster is dropped by backendCallback). So the newcomer acknowledges
 * it and the moderator re-sends, with the then-current state, until it does.
 * The delay doubles each time: sends land at 0, 0.5, 1.5, 3.5, 7.5, 15.5 and
 * 31.5s. The cap is for clients that predate the ack and never answer.
 */
const SYNC_RETRY_BASE_MS = 500;
const SYNC_MAX_ATTEMPTS = 7;

type CoreClientOptions = {
  /** Delay before the first re-send of an unacknowledged sync; doubles after. */
  syncRetryBaseMs?: number;
  /** Total sends of one sync, the first included. */
  syncMaxAttempts?: number;
};

class CoreClient {
  #user: User;
  #machine: MachineType;
  #actor: Actor<MachineType>;
  #syncRetryBaseMs: number;
  #syncMaxAttempts: number;
  /** Newcomers that have not acknowledged their sync yet, by user id. */
  #pendingSyncs = new Map<string, ReturnType<typeof setTimeout> | null>();

  tapUserEvents: tapUserEventsFn | null = null;

  constructor(roomId: string, user: User, options: CoreClientOptions = {}) {
    this.#user = user;
    this.#syncRetryBaseMs = options.syncRetryBaseMs ?? SYNC_RETRY_BASE_MS;
    this.#syncMaxAttempts = options.syncMaxAttempts ?? SYNC_MAX_ATTEMPTS;
    this.#machine = initializeMachine({
      roomId,
      users: [],
      votes: {},
    });

    this.#actor = createActor(this.#machine);
    this.#actor.start();
  }

  subscribe(callback: (state: CoreClientState) => void): Subscription {
    return this.#actor.subscribe((snapshot) => {
      const state = this.#computeState(snapshot);
      callback(state);
    });
  }

  subscribeAs(
    user: User,
    callback: (state: CoreClientState) => void
  ): Subscription {
    const subscription = this.subscribe(callback);

    this.#user = user;
    this.register(user);

    return subscription;
  }

  register(user: User) {
    const userAlreadyExists = this.state.users.some((u) => u.id === user.id);

    // Roster first: the newcomer's acknowledgement is dropped by
    // backendCallback unless its sender is already known.
    this.#actor.send({
      type: VotingEvents.RegisterUser,
      user,
      createdBy: "system",
    });

    if (
      !userAlreadyExists &&
      user.id !== this.#user.id &&
      this.#user.moderator
    ) {
      this.#syncNewcomer(user.id, 1);
    }
  }

  /** Send `targetId` the current state, and again later unless it acknowledges. */
  #syncNewcomer(targetId: string, attempt: number) {
    const { state, votes } = this.state;

    // Mark it pending before sending: the acknowledgement can come back
    // synchronously, and must find something to clear.
    this.#pendingSyncs.set(targetId, null);

    this.tapUserEvents?.({
      type: VotingEvents.ModeratorSync,
      state,
      votes,
      target: targetId,
      createdBy: this.#user.id,
    });

    if (!this.#pendingSyncs.has(targetId)) {
      return;
    }

    if (attempt >= this.#syncMaxAttempts) {
      this.#pendingSyncs.delete(targetId);
      return;
    }

    const timer = setTimeout(
      () => {
        const stillOwed =
          this.#user.moderator &&
          this.state.users.some((u) => u.id === targetId);

        if (stillOwed) {
          this.#syncNewcomer(targetId, attempt + 1);
        } else {
          this.#pendingSyncs.delete(targetId);
        }
      },
      this.#syncRetryBaseMs * 2 ** (attempt - 1)
    );

    this.#pendingSyncs.set(targetId, timer);
  }

  #settleSync(targetId: string) {
    const timer = this.#pendingSyncs.get(targetId);

    if (timer) {
      clearTimeout(timer);
    }
    this.#pendingSyncs.delete(targetId);
  }

  /** Stop re-sending syncs. The client itself stays usable. */
  dispose() {
    for (const targetId of this.#pendingSyncs.keys()) {
      this.#settleSync(targetId);
    }
  }

  update(user: User) {
    if (user.id === this.#user?.id) {
      this.#user = user;
    }

    this.#actor.send({
      type: VotingEvents.UpdateUser,
      id: user.id,
      payload: user,
      createdBy: "system",
    });
  }

  backendCallback = (event: Events) => {
    const { state, users } = this.state;
    const user = users.find((u) => u.id === event.createdBy);

    if (!user) {
      return;
    }

    if (event.type === VotingEvents.ModeratorSyncAck) {
      if (event.target === this.#user.id) {
        this.#settleSync(user.id);
      }
      return;
    }

    if (event.type === VotingEvents.ModeratorSync) {
      this.#actor.send(event);
      // Always answer, a repeat included: a repeat means our last answer was lost.
      this.tapUserEvents?.({
        type: VotingEvents.ModeratorSyncAck,
        target: user.id,
        createdBy: this.#user.id,
      });
    }

    if (state === VotingStates.Idle || state === VotingStates.PoolResult) {
      switch (event.type) {
        case VotingEvents.StartPool:
          this.#actor.send({
            type: VotingEvents.StartPool,
            createdBy: user.id,
          });
          break;
      }
    }

    if (state === VotingStates.Pool || state === VotingStates.PoolVote) {
      switch (event.type) {
        case VotingEvents.EndPool:
          this.#actor.send(event);
          break;
        case VotingEvents.Vote:
          if (!event.vote) {
            break;
          }
          this.#actor.send(event);
          break;
      }
    }
  };

  remove(user: User) {
    this.#settleSync(user.id);
    this.#actor.send({
      type: VotingEvents.RemoveUser,
      user,
      createdBy: "system",
    });
  }

  get state(): CoreClientState {
    const machineStateSnapshot = this.#actor.getSnapshot();

    return this.#computeState(machineStateSnapshot);
  }

  #computeState(
    machineStateSnapshot: SnapshotFrom<MachineType>
  ): CoreClientState {
    const user = this.#user;
    const currentMachineState = machineStateSnapshot.value;
    const { votes, users, roomId } = machineStateSnapshot.context;
    const moderator = user?.moderator ?? false;

    const moderatorEmpty = users.every((u) => !u.moderator);

    const sharedState: SharedMachineStates = {
      currentUser: users.find((u) => u.id === user.id) ?? user,
      moderatorEmpty,
      votes,
      users,
      roomId,
    };

    switch (currentMachineState) {
      case VotingStates.Pool:
      case VotingStates.PoolVote: {
        return user?.moderator
          ? ({
              state: currentMachineState,
              ...sharedState,
              moderator,
              vote: this.#voteActionByCurrentUser,
              endSession: this.#endSessionAction,
            } as PoolModeratorState)
          : ({
              state: currentMachineState,
              ...sharedState,
              moderator,
              vote: this.#voteActionByCurrentUser,
            } as PoolNonModeratorState);
      }
      default: {
        return user?.moderator
          ? ({
              ...sharedState,
              moderator,
              state: currentMachineState,
              startSession: this.#startSessionAction,
            } as IdleResultsModeratorState)
          : ({
              ...sharedState,
              moderator,
              state: currentMachineState,
            } as IdleResultsNonModeratorState);
      }
    }
  }

  #voteActionByCurrentUser = (vote: string) =>
    this.#voteAction(vote, this.#user);

  #voteAction = (vote: string, user: User) => {
    if (user.id === this.#user.id) {
      this.#user.vote = vote;
    }

    this.#publishEvent({ type: VotingEvents.Vote, vote, createdBy: user.id });
  };

  #endSessionAction = () => {
    this.#publishEvent({
      type: VotingEvents.EndPool,
      createdBy: this.#user.id,
    });
  };

  #startSessionAction = () => {
    this.#user.vote = null;
    this.#publishEvent({
      type: VotingEvents.StartPool,
      createdBy: this.#user.id,
    });
  };

  #publishEvent(eventData: Events) {
    this.#actor.send(eventData);
    this.tapUserEvents?.(eventData);
  }
}

export { CoreClient };
