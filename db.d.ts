import { type PoolClient } from "pg";
export type BananaStatus = "idle" | "waiting" | "eaten";
export type BananaState = {
    bananaId: string | null;
    peeled: boolean;
    assignedSubscriberId: string | null;
};
export type SubscriberRecord = {
    id: string;
    callbackUrl: string;
    status: "idle" | "waiting" | "assigned";
    failureCount: number;
};
export type SubscriberInput = {
    id: string;
    callbackUrl: string;
    status: "idle" | "waiting" | "assigned";
};
export type EaterState = {
    bananaId: string | null;
    status: BananaStatus;
    waiting: boolean;
    subscriberId: string | null;
};
type BananaStore = {
    init(): Promise<void>;
    load(): Promise<BananaState>;
    save(state: BananaState): Promise<void>;
    withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
    lockBanana(client: PoolClient): Promise<{
        banana_id: string | null;
        peeled: boolean;
        assigned_subscriber_id: string | null;
    }>;
    selectNextWaitingSubscriber(client: PoolClient): Promise<SubscriberRecord | null>;
    setBananaStateTx(client: PoolClient, state: {
        bananaId: string | null;
        peeled: boolean;
        assignedSubscriberId: string | null;
    }): Promise<void>;
    setSubscriberStatusTx(client: PoolClient, id: string, status: "idle" | "waiting" | "assigned"): Promise<void>;
    upsertSubscriberTx(subscriber: SubscriberInput, client: PoolClient): Promise<SubscriberRecord>;
    getSubscriberForUpdate(id: string, client: PoolClient): Promise<SubscriberRecord | null>;
    resetSubscriberFailureTx(id: string, client: PoolClient): Promise<void>;
    listSubscribers(status?: string): Promise<SubscriberRecord[]>;
    getSubscriber(id: string): Promise<SubscriberRecord | null>;
    upsertSubscriber(subscriber: SubscriberInput): Promise<SubscriberRecord>;
    setSubscriberStatus(id: string, status: "idle" | "waiting" | "assigned"): Promise<void>;
    incrementSubscriberFailure(id: string): Promise<void>;
    resetSubscriberFailure(id: string): Promise<void>;
    removeSubscriber(id: string): Promise<void>;
    setAssignedSubscriber(id: string | null): Promise<void>;
    reserveBananaForSubscriber(id: string): Promise<boolean>;
    close(): Promise<void>;
};
type EaterStore = {
    init(): Promise<void>;
    load(): Promise<EaterState>;
    save(state: EaterState): Promise<void>;
    close(): Promise<void>;
};
export declare function createBananaStore(envVar?: string): BananaStore;
export declare function createEaterStore(envVar?: string): EaterStore;
export {};
//# sourceMappingURL=db.d.ts.map