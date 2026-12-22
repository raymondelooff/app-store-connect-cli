// The shape of commands.json, which scripts/cli-commands.mjs generates.
import commands from "./commands.json" with { type: "json" };

export interface Flag {
    type: "string" | "number" | "boolean" | "json";
    list?: true;
    enum?: string[];
    required?: true;
    /** The client's name for a query parameter. */
    query?: string;
    /** Where the value goes in the request body. */
    path?: string[];
    /** The resource type an id refers to. */
    resource?: string;
}

export interface Command {
    /** Group and method of the generated client. */
    call: [string, string];
    http: string;
    args: string[];
    flags: Record<string, Flag>;
    /** The media type of a response that is not plain JSON. */
    accept?: string;
    /** The type of the resource in the body, and whether it repeats the id of the path. */
    body?: { type?: string; id?: true };
    deprecated?: true;
}

export const table = commands as unknown as Record<string, Record<string, Command>>;
