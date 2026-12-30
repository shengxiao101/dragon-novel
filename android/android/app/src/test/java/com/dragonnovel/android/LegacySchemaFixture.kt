package com.dragonnovel.android

internal fun removeReadViews(repo:ProjectRepository){
 val db=repo.writableDatabase
 db.execSQL("DROP INDEX events_project_sequence")
 db.execSQL("DROP TABLE chapter_views")
 db.execSQL("DROP TABLE project_views")
}
