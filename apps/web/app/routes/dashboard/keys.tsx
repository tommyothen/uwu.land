import type { ApiKeySummary } from "@uwu/shared";
import { useState } from "react";
import { KeyCreate } from "@/components/key-create";
import { KeyList } from "@/components/key-list";

export default function DashboardKeysPage() {
	const [latest, setLatest] = useState<ApiKeySummary | undefined>(undefined);
	const [revokedId, setRevokedId] = useState<string>();

	function handleRevoked(id: string) {
		setRevokedId(id);
		setLatest(key => key?.id === id ? undefined : key);
	}

	return (
		<div>
			<h1 className="text-2xl font-semibold tracking-tight">API keys</h1>
			<div className="mt-6">
				<KeyCreate onCreated={setLatest} revokedId={revokedId} />
			</div>
			<KeyList prepend={latest} onRevoked={handleRevoked} />
		</div>
	);
}
