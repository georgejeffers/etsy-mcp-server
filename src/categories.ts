interface TaxonomyNode {
    id: number;
    name: string;
    children?: TaxonomyNode[];
}

export interface Category {
    taxonomy_id: number;
    /** Names from the top level down, such as "Home & Living > Kitchen & Dining". */
    path: string;
    /** False when the category has more specific ones below it. */
    is_most_specific: boolean;
}

export function flattenCategories(nodes: TaxonomyNode[], parents: string[] = []): Category[] {
    return nodes.flatMap(node => {
        const names = [...parents, node.name];
        const children = node.children ?? [];
        return [
            { taxonomy_id: node.id, path: names.join(' > '), is_most_specific: children.length === 0 },
            ...flattenCategories(children, names)
        ];
    });
}

/** Best match first: the most query words anywhere in the path, then the most in the category's own name, then the shortest name and path. */
export function searchCategories(categories: Category[], query: string): Category[] {
    const wanted = words(query);
    return categories
        .map(category => {
            const all = words(category.path);
            const own = words(category.path.split(' > ').at(-1)!);
            return {
                category,
                inPath: wanted.filter(word => all.includes(word)).length,
                inName: wanted.filter(word => own.includes(word)).length,
                nameLength: own.length,
                pathLength: all.length
            };
        })
        .filter(match => match.inPath > 0)
        .sort((a, b) => b.inPath - a.inPath || b.inName - a.inName || a.nameLength - b.nameLength || a.pathLength - b.pathLength)
        .map(match => match.category);
}

function words(text: string): string[] {
    const found = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return [...new Set(found.map(word => (word.length > 3 ? word.replace(/s$/, '') : word)))];
}
