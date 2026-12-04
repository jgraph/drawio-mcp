// The standalone entry point supplies its resources before importing the server.
export let standalone = null;

export function configureStandalone(options)
{
  standalone = options;
}
