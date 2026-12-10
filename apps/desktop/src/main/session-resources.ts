import { releaseManagedSessionServices, releaseManagedValidation } from "./managed-services-ipc";
import { getSession, setSessionArchived } from "./workspace-db";

export async function archiveSessionWithResources(
  id: string,
  archived: boolean,
): Promise<void> {
  if (!getSession(id)) return;
  if (archived) {
    await releaseManagedValidation(id);
    const result = await releaseManagedSessionServices(id);
    if (!result.ok) throw new Error(result.error);
  }
  setSessionArchived(id, archived);
}
