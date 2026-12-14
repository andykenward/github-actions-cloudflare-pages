/**
 * What a product's Cloudflare delete leaves for the deployment's GitHub
 * record: it goes, or it stays because Cloudflare kept what it records (a
 * Workers Preview that holds other deployments), so a later run can delete
 * them both.
 */
export type DeleteOutcome = 'delete-record' | 'keep-record'
