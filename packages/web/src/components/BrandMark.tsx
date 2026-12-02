export const BrandMark = ({ large = false }: { large?: boolean }) => <img className={`brand-mark${large ? " large" : ""}`} src="./icon.svg" alt="" draggable={false} />;
