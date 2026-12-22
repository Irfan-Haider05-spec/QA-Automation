-- App Map: the pages each browser check visited (paths only), so the map can list a dashboard's pages
alter table plugin_results add column pages jsonb;
