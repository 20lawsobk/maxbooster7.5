export const scriptExtensions: readonly string[];
export const everyCodeFile: readonly string[];
export const dependencyPaths: readonly string[];
export const generatedCopyPaths: readonly string[];
export function isGeneratedCopy(file: string): boolean;
export function languageOf(file: string): string | undefined;
export function repositoryCodeFiles(root: string): string[];
