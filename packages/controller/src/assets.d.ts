// Loader-query asset imports (rspack `?raw` → plain string), used by the
// semantic UI runtime injection. Without this declaration TypeScript treats
// `import x from "…?raw"` as an error.
declare module "*?raw" {
	const content: string;
	export default content;
}