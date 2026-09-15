/**
 * KV Blob Store 处理
 *
 * Agent 协议使用 KV Blob Store 传输大块数据:
 *   - Server → Client: kvServerMessage.setBlobArgs { blobId, blobData }
 *   - Client → Server: kvClientMessage.setBlobResult { id? }
 *
 * 内部 blobData 字符串使用 base64，发送到 Cursor 时还原为原始 JSON/protobuf bytes。
 * JSON 解码后为标准 LLM 消息格式:
 *   { "role": "system", "content": "..." }
 *   { "role": "user", "content": "..." }
 *   { "role": "assistant", "content": [...] }
 */
import { createHash } from 'node:crypto';

const RAW_SHA256_BLOB_ID_PREFIX = 'sha256:';

function encodeRawBlobId(bytes: Uint8Array): string {
    return `${RAW_SHA256_BLOB_ID_PREFIX}${Buffer.from(bytes).toString('base64')}`;
}

export function parseCanonicalBlobId(blobId: string): Uint8Array | undefined {
    if (!blobId.startsWith(RAW_SHA256_BLOB_ID_PREFIX))
        return undefined;

    const encodedDigest = blobId.slice(RAW_SHA256_BLOB_ID_PREFIX.length);
    const digest = Buffer.from(encodedDigest, 'base64');
    if (digest.length !== 32 || digest.toString('base64') !== encodedDigest)
        throw new Error('history_blob_invalid: malformed sha256 identifier');
    return digest;
}

/** Create Cursor's native identifier from the exact stored bytes. */
export function createBlobId(bytes: Uint8Array): string {
    return encodeRawBlobId(createHash('sha256').update(bytes).digest());
}

/** Convert the lossless internal identifier into the exact protocol bytes. */
export function blobIdToWireBytes(blobId: string): Uint8Array {
    const digest = parseCanonicalBlobId(blobId);
    if (!digest)
        return new TextEncoder().encode(blobId);
    return digest;
}

/** Preserve native 32-byte identifiers and historical textual identifiers. */
export function blobIdFromWireBytes(bytes: Uint8Array): string {
    if (bytes.length === 32)
        return encodeRawBlobId(bytes);

    const text = Buffer.from(bytes).toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(Buffer.from(bytes)))
        throw new Error('history_blob_invalid: unsupported identifier bytes');
    return text;
}

export function isCanonicalBlobId(blobId: string): boolean {
    return parseCanonicalBlobId(blobId) !== undefined;
}

/** Validate native hashes and the historical hash-over-base64 convention. */
export function blobDataMatchesId(blobId: string, blobData: string): boolean {
    if (isCanonicalBlobId(blobId))
        return createBlobId(Buffer.from(blobData, 'base64')) === blobId;
    return createHash('sha256').update(blobData).digest('base64') === blobId;
}

function finalizeBlobData(bytes: Uint8Array): { blobId: string; blobData: string } {
    return {
        blobId: createBlobId(bytes),
        blobData: Buffer.from(bytes).toString('base64'),
    };
}

/** 将 JSON 编码为 raw UTF-8 blob，并按准确 bytes 计算 native SHA-256 ID。 */
export function encodeBlob(data: unknown): { blobId: string; blobData: string } {
    const json = JSON.stringify(data);
    return finalizeBlobData(Buffer.from(json, 'utf8'));
}

/** 将 protobuf / binary 数据编码为 blob (base64) 并计算 blobId (sha256)。
 *  blobDataRaw 保留原始 bytes，供 kvMessage 直接发给客户端（fork 时客户端 fromBinary 需要 raw protobuf）。 */
export function encodeBinaryBlob(bytes: Uint8Array): { blobId: string; blobData: string; blobDataRaw: Uint8Array } {
    const { blobId, blobData } = finalizeBlobData(bytes);
    return { blobId, blobData, blobDataRaw: bytes };
}

/** 解码 blob base64 → JSON */
export function decodeBlob(blobData: string): unknown {
    const json = Buffer.from(blobData, 'base64').toString('utf-8');
    return JSON.parse(json);
}

/** 构造 system prompt blob */
export function buildSystemPromptBlob(modelId: string): { blobId: string; blobData: string } {
    return encodeBlob({
        role: 'system',
        content: `You are an AI coding assistant, powered by ${modelId}.\n\nYou operate in Cursor.\n\nYou are a coding agent that helps the USER with software engineering tasks.`,
    });
}

/** 构造 user message blob */
export function buildUserMessageBlob(
    text: string,
    env?: { osVersion?: string; shell?: string; workspacePaths?: string[] },
): { blobId: string; blobData: string } {
    let content = '';

    if (env) {
        content += '<user_info>\n';
        if (env.osVersion) content += `OS Version: ${env.osVersion}\n`;
        if (env.shell) content += `Shell: ${env.shell}\n`;
        if (env.workspacePaths?.length) content += `Workspace Path: ${env.workspacePaths[0]}\n`;
        content += '</user_info>\n\n';
    }

    content += `<user_query>\n${text}\n</user_query>`;

    return encodeBlob({ role: 'user', content });
}
