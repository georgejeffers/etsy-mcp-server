import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 20 * 1024 * 1024;

/** Reads an image from the configured folder. Nothing outside that folder can be read, including through symlinks. */
export async function readListingImage(dir: string, fileName: string): Promise<{ bytes: Buffer<ArrayBuffer>; mimeType: string }> {
    let root: string;
    try {
        root = await realpath(dir);
    } catch {
        throw new Error(`The image folder ${dir} does not exist. The user must set ETSY_IMAGE_SOURCE_DIR to a folder with the product photos and restart the server.`);
    }

    const requested = path.resolve(root, fileName);
    if (!isInside(root, requested)) {
        throw new Error(`file_name must be a file inside the image folder ${root}. The user can move the image there.`);
    }
    let file: string;
    try {
        file = await realpath(requested);
    } catch {
        throw new Error(`There is no file "${fileName}" in the image folder ${root}. ${await describeFolder(root)}`);
    }
    if (!isInside(root, file)) {
        throw new Error(`"${fileName}" is a link to a file outside the image folder ${root}, so it was not read.`);
    }

    const info = await stat(file);
    if (!info.isFile()) throw new Error(`"${fileName}" is not a file.`);
    if (info.size > MAX_BYTES) throw new Error(`"${fileName}" is ${Math.ceil(info.size / 1024 / 1024)} MB. This server sends images of up to 20 MB, so resize it first.`);

    const bytes = await readFile(file);
    const mimeType = sniffImageType(bytes);
    if (!mimeType) throw new Error(`"${fileName}" is not a JPEG, PNG or GIF image, whatever its extension says. Convert it first.`);
    return { bytes, mimeType };
}

function isInside(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function describeFolder(root: string): Promise<string> {
    const names = (await readdir(root)).filter(name => /\.(jpe?g|png|gif)$/i.test(name)).sort();
    if (names.length === 0) return 'The folder has no JPEG, PNG or GIF files.';
    const more = names.length > 20 ? ` and ${names.length - 20} more` : '';
    return `Images there: ${names.slice(0, 20).join(', ')}${more}.`;
}

function sniffImageType(bytes: Buffer): string | undefined {
    if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
    if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
    return undefined;
}
